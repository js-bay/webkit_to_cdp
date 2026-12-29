//! state_tcas model exploration, TLA+ specification locking, and ITF trace replay
//! harness for the webkit_to_cdp Bridge lifecycle.
//!
//! Covers UrlBreakpoint x Debugger.disable x aggregate remove timeout x replay x
//! explicit Bridge.detach x socket close against the real `webkit_to_cdp.cdp.Bridge`.
//!
//! Run: `zig build test-state-tcas -Dstate-tcas=true --summary all`
//! Update locked TLA+ declarations:
//!   touch .state_tcas-update-tla && zig build test-state-tcas -Dstate-tcas=true && rm -f .state_tcas-update-tla

const std = @import("std");
const state_tcas = @import("state_tcas");
const bridge_pkg = @import("webkit_to_cdp");
const transport = @import("cdp_transport");

const cdp = bridge_pkg.cdp;
const wir = bridge_pkg.wir;

pub const BridgeAct = enum {
    open_session,
    open_second_session,
    set_url_bp,
    url_bp_initial_reply_empty_locs,
    script_parsed,
    bp_replay_reply,
    remove_url_bp,
    remove_timeout,
    remove_alias_reply,
    disable_debugger,
    disable_confirm,
    explicit_detach,
    send_cmd_while_detached,
    late_relay_reply,
    late_relay_event,
    socket_close,
};

pub const BridgeState = enum {
    disconnected,
    attached,
    detached,
};

pub const BpState = enum {
    none,
    pending_init,
    ready_replay,
    replaying,
    active_with_alias,
    removing,
    cleanup_failed,
    disabling,
};

pub const BridgeConfig = struct {
    pub const max_sessions: usize = 1;
    pub const max_did_close: usize = 1;
    pub const max_remove_replies: usize = 1;
    pub const request_timeout_ms: usize = 1000;
};

pub const ProjectedState = struct {
    state: BridgeState,
    active_sessions: usize,
    did_close: usize,
    bp_state: BpState,
    cleanup_failed: bool,
    remove_replies: usize,
    disable_pending: bool,
};

const primary_session_id: transport.SessionId = 1;
const secondary_session_id: transport.SessionId = 2;
const cmd_set_bp_id: i64 = 10;
const cmd_remove_bp_id: i64 = 20;
const cmd_disable_id: i64 = 30;
const cmd_detached_id: i64 = 40;

const ModelRelay = struct {
    allocator: std.mem.Allocator,
    did_close_count: usize = 0,
    connect_count: usize = 0,
    in_detached_phase: bool = false,
    detached_send_count: usize = 0,
    disable_confirmed: bool = false,
    replay_after_disable_count: usize = 0,
    init_bp_relay_id: u64 = 0,
    replay_bp_relay_id: u64 = 0,
    disable_relay_id: u64 = 0,
    remove_relay_ids: [4]u64 = .{ 0, 0, 0, 0 },
    remove_relay_count: usize = 0,
    expect_replay_send: bool = false,

    fn reset(self: *ModelRelay) void {
        const allocator = self.allocator;
        self.* = .{ .allocator = allocator };
    }

    fn connectFrontend(ctx: *anyopaque, target: *const wir.Target) void {
        _ = target;
        const self: *ModelRelay = @ptrCast(@alignCast(ctx));
        self.connect_count += 1;
    }

    fn sendDidClose(ctx: *anyopaque, target: *const wir.Target) bool {
        _ = target;
        const self: *ModelRelay = @ptrCast(@alignCast(ctx));
        self.did_close_count += 1;
        return true;
    }

    fn sendData(ctx: *anyopaque, target: *const wir.Target, json: []const u8) bool {
        _ = target;
        const self: *ModelRelay = @ptrCast(@alignCast(ctx));
        if (self.in_detached_phase) {
            self.detached_send_count += 1;
            return true;
        }
        var parsed = std.json.parseFromSlice(std.json.Value, self.allocator, json, .{}) catch return true;
        defer parsed.deinit();
        if (parsed.value != .object) return true;
        const id_val = parsed.value.object.get("id") orelse return true;
        const method_val = parsed.value.object.get("method") orelse return true;
        if (id_val != .integer or id_val.integer < 0 or method_val != .string) return true;
        const relay_id: u64 = @intCast(id_val.integer);
        const method = method_val.string;

        if (std.mem.eql(u8, method, "Debugger.setBreakpointByUrl")) {
            if (self.disable_confirmed) {
                self.replay_after_disable_count += 1;
            } else if (self.expect_replay_send) {
                self.replay_bp_relay_id = relay_id;
            } else {
                self.init_bp_relay_id = relay_id;
            }
        } else if (std.mem.eql(u8, method, "Debugger.removeBreakpoint")) {
            if (self.remove_relay_count < self.remove_relay_ids.len) {
                self.remove_relay_ids[self.remove_relay_count] = relay_id;
                self.remove_relay_count += 1;
            }
        } else if (std.mem.eql(u8, method, "Debugger.disable")) {
            self.disable_relay_id = relay_id;
        }
        return true;
    }

    fn isClosed(ctx: *anyopaque) bool {
        _ = ctx;
        return false;
    }

    fn nextData(ctx: *anyopaque, timeout_ms: u64, allocator: std.mem.Allocator) anyerror!?[]u8 {
        _ = ctx;
        _ = timeout_ms;
        _ = allocator;
        return null;
    }

    fn relay(self: *ModelRelay) cdp.Relay {
        return .{ .ctx = self, .vtable = &.{
            .connectFrontend = connectFrontend,
            .sendDidClose = sendDidClose,
            .sendData = sendData,
            .isClosed = isClosed,
            .nextData = nextData,
        } };
    }
};

const ModelFrontend = struct {
    allocator: std.mem.Allocator,
    in_detached_phase: bool = false,
    remove_reply_count: usize = 0,
    detached_cmd_error_count: usize = 0,
    detached_forward_count: usize = 0,
    closed_second_session: bool = false,

    fn reset(self: *ModelFrontend) void {
        const allocator = self.allocator;
        self.* = .{ .allocator = allocator };
    }

    fn sendText(ctx: *anyopaque, session: transport.SessionId, text: []const u8) bool {
        _ = session;
        const self: *ModelFrontend = @ptrCast(@alignCast(ctx));
        var parsed = std.json.parseFromSlice(std.json.Value, self.allocator, text, .{}) catch return true;
        defer parsed.deinit();
        if (parsed.value != .object) return true;
        const obj = parsed.value.object;
        const id_val = obj.get("id");
        const has_error = obj.get("error") != null;

        if (id_val) |id| {
            if (id == .integer and id.integer == cmd_remove_bp_id) {
                self.remove_reply_count += 1;
            }
            if (self.in_detached_phase) {
                if (id == .integer and id.integer == cmd_detached_id and has_error) {
                    self.detached_cmd_error_count += 1;
                } else {
                    self.detached_forward_count += 1;
                }
            }
        } else if (self.in_detached_phase) {
            self.detached_forward_count += 1;
        }
        return true;
    }

    fn closeSession(ctx: *anyopaque, session: transport.SessionId) void {
        const self: *ModelFrontend = @ptrCast(@alignCast(ctx));
        if (session == secondary_session_id) self.closed_second_session = true;
    }

    fn boundPort(ctx: *anyopaque) u16 {
        _ = ctx;
        return 0;
    }

    fn frontend(self: *ModelFrontend) cdp.Frontend {
        return .{ .ctx = self, .vtable = &.{
            .sendText = sendText,
            .closeSession = closeSession,
            .boundPort = boundPort,
        } };
    }
};

pub const BridgeTlaContext = struct {
    allocator: std.mem.Allocator,
    relay: ?*ModelRelay = null,
    frontend: ?*ModelFrontend = null,
    bridge: ?*cdp.Bridge = null,
    target: wir.Target = .{
        .application = @constCast("model-app"),
        .application_name = @constCast("ModelApp"),
        .page = 1,
        .title = @constCast("model-target"),
    },

    state: BridgeState = .disconnected,
    bp_state: BpState = .none,
    disable_pending: bool = false,
    disable_confirmed: bool = false,
    tested_second_session: bool = false,
    tested_alias_reply: bool = false,
    tested_detached_cmd: bool = false,
    tested_late_reply: bool = false,
    tested_late_event: bool = false,
    saw_remove_reply: bool = false,
    acts_buf: [16]BridgeAct = undefined,

    pub fn prepare(self: *@This()) !void {
        try self.reset();
    }

    pub fn release(self: *@This()) void {
        self.deinitBridge();
    }

    pub fn deinitBridge(self: *@This()) void {
        if (self.bridge) |b| {
            b.deinit();
            self.bridge = null;
        }
        if (self.relay) |r| {
            self.allocator.destroy(r);
            self.relay = null;
        }
        if (self.frontend) |f| {
            self.allocator.destroy(f);
            self.frontend = null;
        }
    }

    pub fn reset(self: *@This()) !void {
        self.deinitBridge();
        const r = try self.allocator.create(ModelRelay);
        errdefer self.allocator.destroy(r);
        r.* = .{ .allocator = self.allocator };
        const f = try self.allocator.create(ModelFrontend);
        errdefer self.allocator.destroy(f);
        f.* = .{ .allocator = self.allocator };
        const b = try cdp.Bridge.initWithRequestTimeout(
            self.allocator,
            r.relay(),
            f.frontend(),
            self.target,
            BridgeConfig.request_timeout_ms,
        );
        self.relay = r;
        self.frontend = f;
        self.bridge = b;
        self.state = .disconnected;
        self.bp_state = .none;
        self.disable_pending = false;
        self.disable_confirmed = false;
        self.tested_second_session = false;
        self.tested_alias_reply = false;
        self.tested_detached_cmd = false;
        self.tested_late_reply = false;
        self.tested_late_event = false;
        self.saw_remove_reply = false;
    }

    fn ensureBridge(self: *@This()) !void {
        if (self.bridge == null) try self.reset();
    }

    pub fn project(self: *const @This()) ProjectedState {
        var active_sessions: usize = 0;
        var cleanup_failed = false;
        if (self.bridge) |b| {
            for (b.sessions.items) |s| {
                if (!s.detach_sent) active_sessions += 1;
            }
            for (b.url_breakpoints.items) |bp| {
                if (bp.cleanup_failed) cleanup_failed = true;
            }
        }
        const did_close = if (self.relay) |r| r.did_close_count else 0;
        const remove_replies = if (self.frontend) |f| f.remove_reply_count else 0;
        return .{
            .state = self.state,
            .active_sessions = active_sessions,
            .did_close = did_close,
            .bp_state = self.bp_state,
            .cleanup_failed = cleanup_failed,
            .remove_replies = remove_replies,
            .disable_pending = self.disable_pending,
        };
    }

    pub fn key(self: *const @This()) u64 {
        const p = self.project();
        var k: u64 = 0;
        k = (k << 2) | @backingInt(p.state);
        k = (k << 2) | @min(p.active_sessions, 3);
        k = (k << 2) | @min(p.did_close, 3);
        k = (k << 4) | @backingInt(p.bp_state);
        k = (k << 1) | @intFromBool(p.cleanup_failed);
        k = (k << 2) | @min(p.remove_replies, 3);
        k = (k << 1) | @intFromBool(p.disable_pending);
        k = (k << 1) | @intFromBool(self.disable_confirmed);
        k = (k << 1) | @intFromBool(self.tested_second_session);
        k = (k << 1) | @intFromBool(self.tested_alias_reply);
        k = (k << 1) | @intFromBool(self.tested_detached_cmd);
        k = (k << 1) | @intFromBool(self.tested_late_reply);
        k = (k << 1) | @intFromBool(self.tested_late_event);
        return k;
    }

    pub fn enabled(self: *@This()) []const BridgeAct {
        var n: usize = 0;
        const did_close = if (self.relay) |r| r.did_close_count else 0;
        const remove_replies = if (self.frontend) |f| f.remove_reply_count else 0;

        switch (self.state) {
            .disconnected => {
                if (did_close == 0) {
                    self.acts_buf[n] = .open_session;
                    n += 1;
                }
            },
            .attached => {
                if (!self.tested_second_session) {
                    self.acts_buf[n] = .open_second_session;
                    n += 1;
                }
                switch (self.bp_state) {
                    .none => {
                        if (remove_replies == 0 and !self.disable_confirmed) {
                            self.acts_buf[n] = .set_url_bp;
                            n += 1;
                        }
                    },
                    .pending_init => {
                        self.acts_buf[n] = .url_bp_initial_reply_empty_locs;
                        n += 1;
                    },
                    .ready_replay => {
                        self.acts_buf[n] = .script_parsed;
                        n += 1;
                    },
                    .replaying => {
                        self.acts_buf[n] = .bp_replay_reply;
                        n += 1;
                    },
                    .active_with_alias => {
                        if (remove_replies == 0) {
                            self.acts_buf[n] = .remove_url_bp;
                            n += 1;
                        }
                        self.acts_buf[n] = .disable_debugger;
                        n += 1;
                    },
                    .removing => {
                        if (remove_replies == 0) {
                            self.acts_buf[n] = .remove_timeout;
                            n += 1;
                        }
                        self.acts_buf[n] = .disable_debugger;
                        n += 1;
                    },
                    .cleanup_failed => {
                        if (!self.tested_alias_reply) {
                            self.acts_buf[n] = .remove_alias_reply;
                            n += 1;
                        }
                        self.acts_buf[n] = .disable_debugger;
                        n += 1;
                    },
                    .disabling => {
                        self.acts_buf[n] = .disable_confirm;
                        n += 1;
                    },
                }
                self.acts_buf[n] = .explicit_detach;
                n += 1;
                self.acts_buf[n] = .socket_close;
                n += 1;
            },
            .detached => {
                if (!self.tested_detached_cmd) {
                    self.acts_buf[n] = .send_cmd_while_detached;
                    n += 1;
                }
                if (!self.tested_late_reply) {
                    self.acts_buf[n] = .late_relay_reply;
                    n += 1;
                }
                if (!self.tested_late_event) {
                    self.acts_buf[n] = .late_relay_event;
                    n += 1;
                }
                self.acts_buf[n] = .socket_close;
                n += 1;
            },
        }
        return self.acts_buf[0..n];
    }

    pub fn step(self: *@This(), act: BridgeAct, pic: ?*state_tcas.Picture) !void {
        try self.ensureBridge();
        const b = self.bridge.?;
        const r = self.relay.?;
        const f = self.frontend.?;
        const before = @tagName(self.state);
        var mutated = true;
        var buf: [256]u8 = undefined;

        switch (act) {
            .open_session => {
                if (self.state != .disconnected or r.did_close_count != 0) return error.InvalidTransition;
                b.openSession(primary_session_id);
                self.state = .attached;
            },
            .open_second_session => {
                if (self.state != .attached) return error.InvalidTransition;
                b.openSession(secondary_session_id);
                self.tested_second_session = true;
                mutated = false;
                if (!f.closed_second_session or b.sessions.items.len != 1) return error.SafetyViolation;
            },
            .set_url_bp => {
                if (self.state != .attached or self.bp_state != .none) return error.InvalidTransition;
                r.expect_replay_send = false;
                const payload = std.fmt.bufPrint(
                    &buf,
                    "{{\"id\":{d},\"method\":\"Debugger.setBreakpointByUrl\",\"params\":{{\"url\":\"app.js\",\"lineNumber\":1}}}}",
                    .{cmd_set_bp_id},
                ) catch unreachable;
                b.onMessage(primary_session_id, payload);
                if (r.init_bp_relay_id == 0) return error.MissingRelayCommand;
                self.bp_state = .pending_init;
            },
            .url_bp_initial_reply_empty_locs => {
                if (self.state != .attached or self.bp_state != .pending_init) return error.InvalidTransition;
                const reply = std.fmt.bufPrint(
                    &buf,
                    "{{\"id\":{d},\"result\":{{\"breakpointId\":\"bp-1\",\"locations\":[]}}}}",
                    .{r.init_bp_relay_id},
                ) catch unreachable;
                b.deliver(reply);
                self.bp_state = .ready_replay;
            },
            .script_parsed => {
                if (self.state != .attached or self.bp_state != .ready_replay) return error.InvalidTransition;
                r.expect_replay_send = true;
                b.deliver("{\"method\":\"Debugger.scriptParsed\",\"params\":{\"scriptId\":\"s1\",\"url\":\"app.js\"}}");
                r.expect_replay_send = false;
                if (r.replay_bp_relay_id == 0) return error.MissingRelayCommand;
                self.bp_state = .replaying;
            },
            .bp_replay_reply => {
                if (self.state != .attached or self.bp_state != .replaying) return error.InvalidTransition;
                const reply = std.fmt.bufPrint(
                    &buf,
                    "{{\"id\":{d},\"result\":{{\"breakpointId\":\"bp-1-s1\",\"locations\":[{{\"scriptId\":\"s1\",\"lineNumber\":1}}]}}}}",
                    .{r.replay_bp_relay_id},
                ) catch unreachable;
                b.deliver(reply);
                self.bp_state = .active_with_alias;
            },
            .remove_url_bp => {
                if (self.state != .attached or self.bp_state != .active_with_alias) return error.InvalidTransition;
                r.remove_relay_count = 0;
                const payload = std.fmt.bufPrint(
                    &buf,
                    "{{\"id\":{d},\"method\":\"Debugger.removeBreakpoint\",\"params\":{{\"breakpointId\":\"bp-1\"}}}}",
                    .{cmd_remove_bp_id},
                ) catch unreachable;
                b.onMessage(primary_session_id, payload);
                if (r.remove_relay_count < 2) return error.MissingAliasRemove;
                self.bp_state = .removing;
            },
            .remove_timeout => {
                if (self.state != .attached or self.bp_state != .removing) return error.InvalidTransition;
                const started_ms: i64 = if (b.url_breakpoints.items.len > 0)
                    b.url_breakpoints.items[0].remove_started_ms orelse 0
                else
                    0;
                b.checkBreakpointRemoveTimeoutsAt(started_ms + @as(i64, BridgeConfig.request_timeout_ms));
                self.bp_state = .cleanup_failed;
                self.saw_remove_reply = (f.remove_reply_count == 1);
            },
            .remove_alias_reply => {
                if (self.state != .attached or self.bp_state != .cleanup_failed) return error.InvalidTransition;
                var i: usize = 0;
                while (i < r.remove_relay_count) : (i += 1) {
                    const reply = std.fmt.bufPrint(
                        &buf,
                        "{{\"id\":{d},\"result\":{{}}}}",
                        .{r.remove_relay_ids[i]},
                    ) catch unreachable;
                    b.deliver(reply);
                }
                self.tested_alias_reply = true;
                mutated = false;
            },
            .disable_debugger => {
                if (self.state != .attached) return error.InvalidTransition;
                switch (self.bp_state) {
                    .active_with_alias, .removing, .cleanup_failed => {},
                    else => return error.InvalidTransition,
                }
                const payload = std.fmt.bufPrint(
                    &buf,
                    "{{\"id\":{d},\"method\":\"Debugger.disable\",\"params\":{{}}}}",
                    .{cmd_disable_id},
                ) catch unreachable;
                b.onMessage(primary_session_id, payload);
                if (r.disable_relay_id == 0) return error.MissingRelayCommand;
                self.disable_pending = true;
                self.bp_state = .disabling;
                if (f.remove_reply_count == 1) self.saw_remove_reply = true;
            },
            .disable_confirm => {
                if (self.state != .attached or self.bp_state != .disabling) return error.InvalidTransition;
                const reply = std.fmt.bufPrint(
                    &buf,
                    "{{\"id\":{d},\"result\":{{}}}}",
                    .{r.disable_relay_id},
                ) catch unreachable;
                b.deliver(reply);
                r.disable_confirmed = true;
                self.disable_confirmed = true;
                self.disable_pending = false;
                self.bp_state = .none;
                // A later script parse for the same URL must not resurrect the disabled breakpoint.
                b.deliver("{\"method\":\"Debugger.scriptParsed\",\"params\":{\"scriptId\":\"s2\",\"url\":\"app.js\"}}");
            },
            .explicit_detach => {
                if (self.state != .attached) return error.InvalidTransition;
                if (!b.sendExplicitDetach(primary_session_id)) return error.DetachFailed;
                r.in_detached_phase = true;
                f.in_detached_phase = true;
                self.state = .detached;
                self.bp_state = .none;
                self.disable_pending = false;
            },
            .send_cmd_while_detached => {
                if (self.state != .detached) return error.InvalidTransition;
                const payload = std.fmt.bufPrint(
                    &buf,
                    "{{\"id\":{d},\"method\":\"Debugger.enable\",\"params\":{{}}}}",
                    .{cmd_detached_id},
                ) catch unreachable;
                b.onMessage(primary_session_id, payload);
                // Repeat explicit detach must remain idempotent and never resend didClose.
                if (!b.sendExplicitDetach(primary_session_id)) return error.DetachFailed;
                self.tested_detached_cmd = true;
                mutated = false;
            },
            .late_relay_reply => {
                if (self.state != .detached) return error.InvalidTransition;
                const late_id: u64 = if (r.init_bp_relay_id != 0) r.init_bp_relay_id else if (r.disable_relay_id != 0) r.disable_relay_id else 9999;
                const reply = std.fmt.bufPrint(
                    &buf,
                    "{{\"id\":{d},\"result\":{{\"breakpointId\":\"late-bp\",\"locations\":[]}}}}",
                    .{late_id},
                ) catch unreachable;
                b.deliver(reply);
                self.tested_late_reply = true;
                mutated = false;
            },
            .late_relay_event => {
                if (self.state != .detached) return error.InvalidTransition;
                b.deliver("{\"method\":\"Debugger.paused\",\"params\":{\"callFrames\":[],\"reason\":\"other\"}}");
                self.tested_late_event = true;
                mutated = false;
            },
            .socket_close => {
                if (self.state == .disconnected) return error.InvalidTransition;
                b.closeSession(primary_session_id);
                r.in_detached_phase = true;
                f.in_detached_phase = true;
                self.state = .disconnected;
                self.bp_state = .none;
                self.disable_pending = false;
            },
        }

        const after = @tagName(self.state);
        if (pic) |p| {
            try p.observe(self.allocator, .{
                .before = before,
                .after = after,
                .label = @tagName(act),
                .rejected = false,
                .mutated = mutated,
                .note = @tagName(self.bp_state),
                .from = "Frontend",
                .to = "Bridge",
            });
        }
    }
};

const ExploreStepAdapter = struct {
    inner: *BridgeTlaContext,

    pub fn reset(self: *@This()) void {
        self.inner.reset() catch |err| std.debug.panic("BridgeTlaContext reset failed: {s}", .{@errorName(err)});
    }

    pub fn enabled(self: *@This()) []const BridgeAct {
        return self.inner.enabled();
    }

    pub fn step(self: *@This(), act: BridgeAct) !void {
        try self.inner.step(act, null);
    }

    pub fn key(self: *const @This()) u64 {
        return self.inner.key();
    }
};

const ReplayCtx = state_tcas.explore.ActLogReplay(BridgeAct, ExploreStepAdapter, null);

fn checkBridgeSafety(replay: *ReplayCtx) !void {
    const ctx = replay.inner.inner;
    const b = ctx.bridge orelse return error.SafetyViolation;
    const r = ctx.relay orelse return error.SafetyViolation;
    const f = ctx.frontend orelse return error.SafetyViolation;
    const p = ctx.project();

    // 1. Single active relay session invariant.
    if (b.sessions.items.len > BridgeConfig.max_sessions) return error.SafetyViolation;
    if (p.active_sessions > BridgeConfig.max_sessions) return error.SafetyViolation;

    // 2. Relay didClose sent at most once.
    if (r.did_close_count > BridgeConfig.max_did_close) return error.SafetyViolation;

    // 3. Timed-out or canceled aggregate URL breakpoint removal never double-answers.
    if (f.remove_reply_count > BridgeConfig.max_remove_replies) return error.SafetyViolation;

    // 4. cleanup_failed remains set until confirmed Debugger.disable or detach/disconnect.
    if (ctx.bp_state == .cleanup_failed) {
        if (b.url_breakpoints.items.len == 0 or !b.url_breakpoints.items[0].cleanup_failed) {
            return error.SafetyViolation;
        }
    }

    // 5. Detached session never forwards late relay replies/events or accepts normal commands.
    if (ctx.state == .detached) {
        if (p.active_sessions != 0) return error.SafetyViolation;
        if (!b.isSessionDetached(primary_session_id)) return error.SafetyViolation;
        if (f.detached_forward_count != 0) return error.SafetyViolation;
        if (r.detached_send_count != 0) return error.SafetyViolation;
    }

    // 6. Confirmed Debugger.disable clears breakpoints and never resurrects them on later scripts.
    if (ctx.disable_confirmed and ctx.bp_state == .none) {
        if (b.url_breakpoints.items.len != 0) return error.SafetyViolation;
        if (r.replay_after_disable_count != 0) return error.SafetyViolation;
    }
}

fn livenessEnabled(_: *ReplayCtx) bool {
    return true;
}

fn livenessGoal(replay: *ReplayCtx) bool {
    const ctx = replay.inner.inner;
    return ctx.state == .disconnected and
        ctx.disable_confirmed and
        ctx.saw_remove_reply and
        ctx.tested_detached_cmd and
        ctx.tested_late_reply and
        ctx.tested_late_event and
        (if (ctx.relay) |r| r.did_close_count == 1 else false);
}

test "state_tcas tla: lock webkit_to_cdp bridge model declarations" {
    try state_tcas.tla.lock(
        std.testing.io,
        std.testing.allocator,
        "formal/webkit_to_cdp_bridge_model.tla",
        "webkit_to_cdp_bridge_model",
        BridgeAct,
        BridgeState,
        BridgeConfig,
    );
}

test "state_tcas tla: checkExtends and validateSpecSyntax confirm bridge spec integrity" {
    const allocator = std.testing.allocator;
    const spec_bytes = try std.Io.Dir.cwd().readFileAlloc(
        std.testing.io,
        "formal/webkit_to_cdp_bridge_spec.tla",
        allocator,
        .limited(1024 * 1024),
    );
    defer allocator.free(spec_bytes);

    try std.testing.expect(state_tcas.tla.checkExtends(spec_bytes, "webkit_to_cdp_bridge_model"));
    try state_tcas.tla.validateSpecSyntax(allocator, spec_bytes);
}

test "state_tcas tla: replay positive bridge lifecycle ITF trace with full action coverage" {
    const allocator = std.testing.allocator;
    const trace_bytes = try std.Io.Dir.cwd().readFileAlloc(
        std.testing.io,
        "formal/positive_bridge_lifecycle_trace.json",
        allocator,
        .limited(1024 * 1024),
    );
    defer allocator.free(trace_bytes);

    var ctx: BridgeTlaContext = .{ .allocator = allocator };
    defer ctx.release();
    var pic: state_tcas.Picture = .{};
    defer pic.deinit(allocator);

    const stats = try state_tcas.tla.replayJsonTrace(
        BridgeAct,
        &ctx,
        allocator,
        trace_bytes,
        &pic,
    );

    try std.testing.expectEqual(@as(usize, 16), stats.actions_replayed);
    try std.testing.expectEqual(@as(usize, 17), stats.states_verified);
    try pic.verifyCoverage(BridgeAct);
    try stats.verifyCoverage(BridgeAct, &pic);

    const itf_json = try pic.renderItfJson(allocator, .{});
    defer allocator.free(itf_json);
    try std.testing.expect(std.mem.indexOf(u8, itf_json, "\"mbt::actionTaken\"") != null);
}

test "state_tcas tla: replay negative detached forward trace expecting ActionNotEnabled" {
    const allocator = std.testing.allocator;
    const trace_bytes = try std.Io.Dir.cwd().readFileAlloc(
        std.testing.io,
        "formal/negative_detached_forward_trace.json",
        allocator,
        .limited(1024 * 1024),
    );
    defer allocator.free(trace_bytes);

    var ctx: BridgeTlaContext = .{ .allocator = allocator };
    defer ctx.release();

    const stats = try state_tcas.tla.replayJsonTraceWithOptions(
        BridgeAct,
        &ctx,
        allocator,
        trace_bytes,
        null,
        .{
            .expect_rejection = .{
                .at_step = 3,
                .err = error.ActionNotEnabled,
            },
        },
    );

    try std.testing.expectEqual(@as(usize, 2), stats.actions_replayed);
}

test "state_tcas explore: bounded dfsKeyed verifies Bridge safety and reachability" {
    const allocator = std.testing.allocator;
    var ctx: BridgeTlaContext = .{ .allocator = allocator };
    try ctx.prepare();
    defer ctx.release();

    var adapter: ExploreStepAdapter = .{ .inner = &ctx };
    var replay = ReplayCtx.init(allocator, &adapter);
    defer replay.deinit();

    var saf = state_tcas.monitor.Safety(*ReplayCtx){
        .ctx = &replay,
        .checkFn = checkBridgeSafety,
    };
    var liv = state_tcas.monitor.Liveness(*ReplayCtx){
        .ctx = &replay,
        .enabledFn = livenessEnabled,
        .goalFn = livenessGoal,
    };
    var monitored = state_tcas.monitor.MonitoredKeyed(BridgeAct, ReplayCtx){
        .inner = &replay,
        .saf = &saf,
        .liv = &liv,
    };

    var stats: state_tcas.explore.Stats = .{};
    var visited = std.AutoHashMap(u64, void).init(allocator);
    defer visited.deinit();

    try state_tcas.explore.dfsKeyed(BridgeAct, u64, &monitored, 1024, &stats, &visited);
    try std.testing.expect(stats.visits >= 20);
    try std.testing.expect(saf.observations >= stats.expansions);
    try std.testing.expect(liv.reached);
    try liv.finish();
}
