//! Synchronizes the single debugger frontend's confirmed URL rules with WebKit.
const std = @import("std");
const transport = @import("cdp_transport");
const types = @import("cdp_types.zig");
const Bridge = @import("cdp.zig").Bridge;

pub const max_patterns = 256;
pub const max_pattern_bytes = 4096;
const method = "Debugger.setShouldBlackboxURL";

const Command = struct {
    id: u64,
    json: []const u8,
};

const Params = struct {
    url: []const u8,
    shouldBlackbox: bool,
    caseSensitive: bool = true,
    isRegex: bool = true,
};

pub fn replace(self: *Bridge, session: transport.SessionId, client_id: i64, patterns: []const std.json.Value) void {
    var arena = std.heap.ArenaAllocator.init(self.allocator);
    defer arena.deinit();
    const id: std.json.Value = .{ .integer = client_id };
    self.frontend_mutex.lock();
    flushDisabled(self, session);
    const commands = prepare(self, arena.allocator(), session, client_id, patterns) catch |err| {
        self.frontend_mutex.unlock();
        const message = switch (err) {
            error.Busy => "A blackbox update is already in progress",
            error.Detached => "The relay session is detaching",
            error.TooMany => "Too many retained blackbox patterns",
            error.OutOfMemory => "Could not prepare blackbox update",
        };
        return self.replyError(session, id, -32000, message);
    };
    for (commands) |command| {
        if (self.relay.sendData(&self.target, command.json)) continue;
        var pending = self.take(command.id) orelse continue;
        defer self.freePending(pending);
        finish(self, command.id, &pending, .empty);
    }
    flushDisabled(self, session);
    self.frontend_mutex.unlock();
    if (commands.len == 0) self.replyResult(session, id, .empty);
}

// Register the whole batch before sending so even an immediate reply sees the full count.
fn prepare(self: *Bridge, allocator: std.mem.Allocator, session: transport.SessionId, client_id: i64, patterns: []const std.json.Value) ![]const Command {
    var desired: std.StringArrayHashMapUnmanaged(void) = .empty;
    for (patterns) |pattern| try desired.put(allocator, pattern.string, {});

    self.mutex.lock();
    defer self.mutex.unlock();
    const generation = self.sessionGenerationLocked(session) orelse return error.Detached;
    if (self.recovery != null) return error.Detached;
    if (self.blackbox_batch != null) return error.Busy;

    const active = &self.blackbox_patterns;
    // A disable reply may have arrived between the cleanup and the diff.
    for (active.values()) |id| if (id < self.blackbox_disable_cutoff) return error.Busy;
    var changes: std.ArrayList(struct { pattern: []const u8, enabled: bool }) = .empty;
    for (active.keys()) |pattern| {
        if (!desired.contains(pattern)) try changes.append(allocator, .{ .pattern = pattern, .enabled = false });
    }
    const removals = changes.items.len;
    for (desired.keys()) |pattern| {
        if (!active.contains(pattern)) try changes.append(allocator, .{ .pattern = pattern, .enabled = true });
    }
    if (changes.items.len == 0) return &.{};

    // Additions can succeed even if every removal fails. Reserve their slots before writing.
    const additions = changes.items.len - removals;
    if (active.count() + additions > 2 * max_patterns) return error.TooMany;
    try active.ensureUnusedCapacity(self.allocator, additions);
    try self.pending.ensureUnusedCapacity(self.allocator, @intCast(changes.items.len));
    const commands = try allocator.alloc(Command, changes.items.len);
    const batch_id = self.next_id;
    var registered: usize = 0;
    errdefer for (commands[0..registered]) |command| self.removePendingLocked(command.id);
    for (changes.items, commands) |change, *command| {
        const relay_id = self.next_id;
        self.next_id += 1;
        command.* = .{
            .id = relay_id,
            .json = try std.json.Stringify.valueAlloc(allocator, .{
                .id = relay_id,
                .method = method,
                .params = Params{ .url = change.pattern, .shouldBlackbox = change.enabled },
            }, .{}),
        };
        self.pending.putAssumeCapacityNoClobber(relay_id, .{
            .session = session,
            .session_generation = generation,
            .kind = .blackbox_url,
            .blackbox = .{
                .batch_id = batch_id,
                .pattern = try self.allocator.dupe(u8, change.pattern),
                .should_blackbox = change.enabled,
            },
        });
        registered += 1;
    }
    self.blackbox_batch = .{ .id = batch_id, .session = session, .client_id = client_id, .remaining = commands.len };
    return commands;
}

pub fn finish(self: *Bridge, relay_id: u64, pending: *types.Pending, object: std.json.ObjectMap) void {
    // Cleanup writes are session-bound but do not belong to a client batch.
    const change = pending.blackbox orelse return;
    self.mutex.lock();
    if (self.blackbox_batch == null) {
        self.mutex.unlock();
        return;
    }
    const batch = &self.blackbox_batch.?;
    if (batch.id != change.batch_id or self.sessionGenerationLocked(batch.session) != pending.session_generation) {
        self.mutex.unlock();
        return;
    }
    const success = object.get("result") != null and object.get("error") == null;
    const late_add = success and change.should_blackbox and relay_id < self.blackbox_disable_cutoff;
    if (!success) {
        if (batch.first_error == null) recordError(self, batch, object);
    } else {
        const active = &self.blackbox_patterns;
        if (change.should_blackbox) {
            active.putAssumeCapacityNoClobber(change.pattern, relay_id);
            pending.blackbox = null;
        } else if (active.getIndex(change.pattern)) |index| {
            self.allocator.free(active.keys()[index]);
            active.orderedRemoveAt(index);
        }
    }
    batch.remaining -= 1;
    const done = batch.remaining == 0;
    const completed = batch.*;
    if (done) self.blackbox_batch = null;
    self.mutex.unlock();

    if (late_add) tryFlushDisabled(self, pending.*);
    if (!done) return;
    const id: std.json.Value = .{ .integer = completed.client_id };
    if (completed.first_error) |err| {
        defer if (err.message) |message| self.allocator.free(message);
        self.replyError(completed.session, id, err.code, err.message orelse "Could not retain the relay error message");
    } else {
        self.replyResult(completed.session, id, .empty);
    }
}

fn recordError(self: *Bridge, batch: *types.BlackboxBatch, object: std.json.ObjectMap) void {
    var code: i64 = -32000;
    var message: []const u8 = "Could not send blackbox request";
    if (object.get("error")) |err| {
        if (err == .object) {
            if (err.object.get("code")) |value| if (value == .integer) {
                code = value.integer;
            };
            if (err.object.get("message")) |value| if (value == .string) {
                message = value.string;
            };
        }
    }
    const owned = self.allocator.dupe(u8, message) catch null;
    batch.first_error = .{ .code = code, .message = owned };
}

fn unbox(self: *Bridge, session: transport.SessionId, pattern: []const u8) void {
    var arena = std.heap.ArenaAllocator.init(self.allocator);
    defer arena.deinit();
    const id = self.register(session, 0, .blackbox_url, 0, null, null, null);
    if (id == 0) return;
    const json = std.json.Stringify.valueAlloc(arena.allocator(), .{
        .id = id,
        .method = method,
        .params = Params{ .url = pattern, .shouldBlackbox = false },
    }, .{}) catch null;
    if (json) |text| {
        if (self.relay.sendData(&self.target, text)) return;
    }
    if (self.take(id)) |pending| self.freePending(pending);
}

// WebKit retains URL rules across disable. Preserve additions sent after the disable request.
pub fn disable(self: *Bridge, pending: types.Pending) void {
    self.mutex.lock();
    if (self.sessionGenerationLocked(pending.session) != pending.session_generation or pending.blackbox_disable_cutoff <= self.blackbox_disable_cutoff) {
        self.mutex.unlock();
        return;
    }
    self.blackbox_disable_cutoff = pending.blackbox_disable_cutoff;
    const needs_cleanup = self.blackbox_patterns.count() != 0;
    self.mutex.unlock();
    if (needs_cleanup) tryFlushDisabled(self, pending);
}

// A reply can arrive before sendData returns. Ingress drains deferred removals
// after the write and before computing the next diff.
fn tryFlushDisabled(self: *Bridge, pending: types.Pending) void {
    if (!self.frontend_mutex.tryLock()) return;
    defer self.frontend_mutex.unlock();
    if (self.isCurrentSessionGeneration(pending.session, pending.session_generation)) flushDisabled(self, pending.session);
}

/// Called with frontend_mutex held. Only rules older than the confirmed disable need removal.
pub fn flushDisabled(self: *Bridge, session: transport.SessionId) void {
    self.mutex.lock();
    if (self.blackbox_disable_cutoff == 0 or self.sessionGenerationLocked(session) == null) {
        self.mutex.unlock();
        return;
    }
    var removed: [2 * max_patterns][]const u8 = undefined;
    var count: usize = 0;
    const active = &self.blackbox_patterns;
    var index = active.count();
    while (index > 0) {
        index -= 1;
        if (active.values()[index] >= self.blackbox_disable_cutoff) continue;
        removed[count] = active.keys()[index];
        count += 1;
        active.swapRemoveAt(index);
    }
    self.mutex.unlock();
    for (removed[0..count]) |pattern| {
        unbox(self, session, pattern);
        self.allocator.free(pattern);
    }
}

pub fn clearLocked(self: *Bridge) void {
    for (self.blackbox_patterns.keys()) |pattern| self.allocator.free(pattern);
    self.blackbox_patterns.deinit(self.allocator);
    self.blackbox_patterns = .empty;
    if (self.blackbox_batch) |batch| {
        if (batch.first_error) |err| if (err.message) |message| self.allocator.free(message);
    }
    self.blackbox_batch = null;
    self.blackbox_disable_cutoff = 0;
}
