//! Fuzz tests for binary plist parsing/encoding, CDP JSON scanning/clock arithmetic,
//! and WIR discovery matching.

const std = @import("std");
const plist = @import("plist.zig");
const cdp_json_scan = @import("cdp_json_scan.zig");
const cdp_protocol = @import("cdp_protocol.zig");
const cdp_adapters = @import("cdp_adapters.zig");
const wir_discovery_match = @import("wir_discovery_match.zig");

const max_fuzz_depth: u8 = 5;
const max_fuzz_nodes: usize = 48;
const max_reencode_depth: u8 = 16;
const max_reencode_nodes: usize = 256;

const ByteCursor = struct {
    data: []const u8,
    pos: usize = 0,

    fn nextByte(self: *ByteCursor) u8 {
        if (self.pos >= self.data.len) return 0;
        const b = self.data[self.pos];
        self.pos += 1;
        return b;
    }

    fn readU64(self: *ByteCursor) u64 {
        var value: u64 = 0;
        var i: usize = 0;
        while (i < 8) : (i += 1) {
            value = (value << 8) | self.nextByte();
        }
        return value;
    }

    fn readI64(self: *ByteCursor) i64 {
        return @bitCast(self.readU64());
    }

    fn readSlice(self: *ByteCursor, max_len: usize) []const u8 {
        if (self.pos >= self.data.len) return &.{};
        const len = @min(@as(usize, self.nextByte()) % (max_len + 1), self.data.len - self.pos);
        const slice = self.data[self.pos .. self.pos + len];
        self.pos += len;
        return slice;
    }

    fn rest(self: *ByteCursor) []const u8 {
        if (self.pos >= self.data.len) return &.{};
        const slice = self.data[self.pos..];
        self.pos = self.data.len;
        return slice;
    }
};

fn seed(comptime body: []const u8) []const u8 {
    const Storage = struct {
        const bytes = std.mem.toBytes(std.mem.nativeToLittle(u32, @as(u32, body.len))) ++ body[0..body.len].*;
    };
    return &Storage.bytes;
}

fn singleObjectSeed(comptime body: []const u8) []const u8 {
    const Storage = struct {
        const table_offset: u8 = @intCast(8 + body.len);
        const trailer = [_]u8{
            0, 0, 0, 0, 0, 0, 1, 1,
            0, 0, 0, 0, 0, 0, 0, 1,
            0, 0, 0, 0, 0, 0, 0, 0,
            0, 0, 0, 0, 0, 0, 0, table_offset,
        };
        const bplist = "bplist00"[0..8].* ++ body[0..body.len].* ++ [_]u8{8} ++ trailer;
    };
    return seed(&Storage.bplist);
}

fn jsonSeed(comptime method_choice: u8, comptime json: []const u8) []const u8 {
    const Storage = struct {
        const header = [_]u8{
            0x03, // both started_ms and now_ms non-null
            0, 0, 0, 0, 0, 0, 0, 10, // started_ms = 10
            0, 0, 0, 0, 0, 0, 0, 20, // now_ms = 20
            0, 0, 0, 0, 0, 0, 0, 50, // timeout_ms = 50
            0, 0, 0, 0, 0, 0, 0, 100, // timeout_delta = 100
            0, 0, 0, 0, 0, 0, 0, 15, // now_delta = 15
            0,             0, 0, 0, 0, 0, 0, 42, // reply_id = 42
            method_choice,
        };
        const bytes = header ++ json[0..json.len].*;
    };
    return seed(&Storage.bytes);
}

fn withinEncodeBudget(value: plist.Value, budget: *usize, depth: u8) bool {
    if (budget.* == 0 or depth == 0) return false;
    budget.* -= 1;
    return switch (value) {
        .array => |items| blk: {
            for (items) |item| {
                if (!withinEncodeBudget(item, budget, depth - 1)) break :blk false;
            }
            break :blk true;
        },
        .dict => |entries| blk: {
            for (entries) |entry| {
                if (budget.* == 0) break :blk false;
                budget.* -= 1;
                if (!withinEncodeBudget(entry.value, budget, depth - 1)) break :blk false;
            }
            break :blk true;
        },
        else => true,
    };
}

fn expectFloatBitsEqual(expected: f64, actual: f64) !void {
    if (std.math.isNan(expected) and std.math.isNan(actual)) return;
    try std.testing.expectEqual(@as(u64, @bitCast(expected)), @as(u64, @bitCast(actual)));
}

fn expectValueEqual(expected: plist.Value, actual: plist.Value) !void {
    try std.testing.expectEqual(std.meta.activeTag(expected), std.meta.activeTag(actual));
    switch (expected) {
        .null => {},
        .boolean => |flag| try std.testing.expectEqual(flag, actual.boolean),
        .integer => |number| try std.testing.expectEqual(number, actual.integer),
        .real => |number| try expectFloatBitsEqual(number, actual.real),
        .date => |number| try expectFloatBitsEqual(number, actual.date),
        .uid => |id| try std.testing.expectEqual(id, actual.uid),
        .string => |text| try std.testing.expectEqualStrings(text, actual.string),
        .data => |bytes| try std.testing.expectEqualSlices(u8, bytes, actual.data),
        .array => |items| {
            try std.testing.expectEqual(items.len, actual.array.len);
            for (items, actual.array) |left, right| {
                try expectValueEqual(left, right);
            }
        },
        .dict => |entries| {
            try std.testing.expectEqual(entries.len, actual.dict.len);
            for (entries, actual.dict) |left, right| {
                try std.testing.expectEqualStrings(left.key, right.key);
                try expectValueEqual(left.value, right.value);
            }
        },
    }
}

fn buildUtf8String(allocator: std.mem.Allocator, cursor: *ByteCursor, max_tokens: usize) ![]u8 {
    var out: std.ArrayListUnmanaged(u8) = .empty;
    const count: usize = @as(usize, cursor.nextByte()) % (max_tokens + 1);
    const multibyte = [_][]const u8{ "é", "π", "中", "🚀" };
    var i: usize = 0;
    while (i < count) : (i += 1) {
        const b = cursor.nextByte();
        if (b < 0x10) {
            try out.appendSlice(allocator, multibyte[b % multibyte.len]);
        } else if (b < 0x7f) {
            try out.append(allocator, b);
        } else {
            try out.append(allocator, 'a' + (b % 26));
        }
    }
    return out.toOwnedSlice(allocator);
}

fn buildStructuredValue(
    allocator: std.mem.Allocator,
    cursor: *ByteCursor,
    depth: u8,
    budget: *usize,
) !plist.Value {
    if (budget.* == 0) return .{ .integer = 0 };
    budget.* -= 1;

    const kind_mod: u8 = if (depth >= max_fuzz_depth) 4 else 6;
    const kind = cursor.nextByte() % kind_mod;
    return switch (kind) {
        0 => .{ .boolean = (cursor.nextByte() & 1) != 0 },
        1 => switch (cursor.nextByte() % 4) {
            0 => .{ .integer = 0 },
            1 => .{ .integer = @as(i64, cursor.nextByte()) },
            2 => .{ .integer = -@as(i64, cursor.nextByte()) - 1 },
            else => .{ .integer = cursor.readI64() },
        },
        2 => .{ .string = try buildUtf8String(allocator, cursor, 24) },
        3 => .{ .data = try allocator.dupe(u8, cursor.readSlice(32)) },
        4 => blk: {
            const len: usize = @min(@as(usize, cursor.nextByte()) % 7, budget.*);
            const items = try allocator.alloc(plist.Value, len);
            for (items) |*item| {
                item.* = try buildStructuredValue(allocator, cursor, depth + 1, budget);
            }
            break :blk .{ .array = items };
        },
        else => blk: {
            const len: usize = @min(@as(usize, cursor.nextByte()) % 7, budget.* / 2);
            const entries = try allocator.alloc(plist.Entry, len);
            for (entries) |*entry| {
                const key = try buildUtf8String(allocator, cursor, 20);
                const val = try buildStructuredValue(allocator, cursor, depth + 1, budget);
                entry.* = .{ .key = key, .value = val };
            }
            break :blk .{ .dict = entries };
        },
    };
}

fn fuzzPlistParse(_: void, smith: *std.testing.Smith) !void {
    var buf: [1024]u8 = undefined;
    const len = smith.slice(&buf);
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const allocator = arena.allocator();

    const parsed = plist.parse(allocator, buf[0..len]) catch return;

    // Guard against DAG-shaped plists that parse compactly with memoization but
    // expand exponentially when serialized as a tree.
    var budget: usize = max_reencode_nodes;
    if (!withinEncodeBudget(parsed, &budget, max_reencode_depth)) return;

    const encoded = plist.encode(allocator, parsed) catch return;
    const reparsed = try plist.parse(allocator, encoded);
    try expectValueEqual(parsed, reparsed);
}

fn fuzzPlistRoundTrip(_: void, smith: *std.testing.Smith) !void {
    var buf: [512]u8 = undefined;
    const len = smith.slice(&buf);
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const allocator = arena.allocator();

    var cursor = ByteCursor{ .data = buf[0..len] };
    var budget: usize = max_fuzz_nodes;
    const value = try buildStructuredValue(allocator, &cursor, 0, &budget);

    const encoded = try plist.encode(allocator, value);
    const decoded = try plist.parse(allocator, encoded);
    try expectValueEqual(value, decoded);
}

fn fuzzCdpJsonScan(_: void, smith: *std.testing.Smith) !void {
    var buf: [1024]u8 = undefined;
    const len = smith.slice(&buf);
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const allocator = arena.allocator();

    var cursor = ByteCursor{ .data = buf[0..len] };
    const flags = cursor.nextByte();
    const started_ms: ?i64 = if ((flags & 1) == 0) null else cursor.readI64();
    const now_ms: ?i64 = if ((flags & 2) == 0) null else cursor.readI64();
    const timeout_ms = cursor.readU64();
    const timeout_delta = cursor.readU64();
    const now_delta = cursor.readU64();
    const reply_id = cursor.readI64();
    const method_choice = cursor.nextByte();
    const payload = cursor.rest();

    // Clock arithmetic invariants: zero overflow, bounded by timeout, monotonic.
    const remaining = cdp_protocol.removeRequestRemainingMs(started_ms, now_ms, timeout_ms);
    const expired = cdp_protocol.removeRequestExpired(started_ms, now_ms, timeout_ms);
    try std.testing.expectEqual(remaining == 0, expired);
    try std.testing.expect(remaining <= timeout_ms);
    if (started_ms == null or now_ms == null) {
        try std.testing.expectEqual(@as(u64, 0), remaining);
        try std.testing.expect(expired);
    } else if (now_ms.? < started_ms.?) {
        try std.testing.expectEqual(@as(u64, 0), remaining);
        try std.testing.expect(expired);
    } else {
        const step: i64 = @intCast(now_delta & std.math.maxInt(i64));
        const later: i64 = now_ms.? +| step;
        const later_remaining = cdp_protocol.removeRequestRemainingMs(started_ms, later, timeout_ms);
        try std.testing.expect(later_remaining <= remaining);
    }

    const longer_timeout = timeout_ms +| timeout_delta;
    const longer_remaining = cdp_protocol.removeRequestRemainingMs(started_ms, now_ms, longer_timeout);
    try std.testing.expect(remaining <= longer_remaining);

    // JSON scanners and reply matching must never panic or leak on arbitrary fragments.
    _ = cdp_json_scan.looksLikePausedEvent(payload);
    if (cdp_json_scan.topLevelRelayId(payload)) |relay_id| {
        if (relay_id <= std.math.maxInt(i64)) {
            _ = cdp_adapters.isReplyTo(allocator, payload, @intCast(relay_id));
        }
    }
    _ = cdp_adapters.isReplyTo(allocator, payload, reply_id);

    const methods = [_][]const u8{
        "Runtime.evaluate",
        "Runtime.callFunctionOn",
        "Runtime.getProperties",
        "Debugger.evaluateOnCallFrame",
        "Debugger.setAsyncCallStackDepth",
        "Debugger.setBreakpointByUrl",
        "Debugger.setBreakpoint",
        "Debugger.continueToLocation",
        "Unknown.method",
    };
    const method = methods[method_choice % methods.len];
    if (std.json.parseFromSlice(std.json.Value, allocator, payload, .{})) |parsed| {
        _ = try cdp_protocol.translateParams(allocator, method, parsed.value);
    } else |_| {}
}

fn buildWirInfo(allocator: std.mem.Allocator, cursor: *ByteCursor) !plist.Value {
    const mode = cursor.nextByte() % 2;
    if (mode == 0) {
        // Application snapshot dictionary (`WIRApplicationDictionaryKey`).
        const app_count: usize = @as(usize, cursor.nextByte()) % 5;
        const app_entries = try allocator.alloc(plist.Entry, app_count);
        for (app_entries) |*entry| {
            const key = try buildUtf8String(allocator, cursor, 12);
            const field_count: usize = @as(usize, cursor.nextByte()) % 3;
            const fields = try allocator.alloc(plist.Entry, field_count);
            for (fields, 0..) |*field, idx| {
                field.key = if (idx == 0) "WIRApplicationIdentifierKey" else "WIRApplicationNameKey";
                field.value = if ((cursor.nextByte() & 7) == 0)
                    .{ .integer = @as(i64, cursor.nextByte()) }
                else if (idx == 0 and (cursor.nextByte() & 1) == 0)
                    .{ .string = key }
                else
                    .{ .string = try buildUtf8String(allocator, cursor, 12) };
            }
            entry.* = .{ .key = key, .value = .{ .dict = fields } };
        }
        const root = try allocator.alloc(plist.Entry, 1);
        root[0] = .{
            .key = "WIRApplicationDictionaryKey",
            .value = if ((cursor.nextByte() & 7) == 0)
                .{ .string = "malformed" }
            else
                .{ .dict = app_entries },
        };
        return .{ .dict = root };
    }

    // Application listing dictionary (`WIRApplicationIdentifierKey` + `WIRListingKey`).
    const app_id = try buildUtf8String(allocator, cursor, 12);
    const page_count: usize = @as(usize, cursor.nextByte()) % 5;
    const page_entries = try allocator.alloc(plist.Entry, page_count);
    for (page_entries) |*entry| {
        entry.key = switch (cursor.nextByte() % 4) {
            0 => try std.fmt.allocPrint(allocator, "{d}", .{cursor.nextByte()}),
            1 => try std.fmt.allocPrint(allocator, "-{d}", .{@as(u16, cursor.nextByte()) + 1}),
            2 => "not-a-number",
            else => try buildUtf8String(allocator, cursor, 8),
        };
        const field_flags = cursor.nextByte();
        var fields: std.ArrayListUnmanaged(plist.Entry) = .empty;
        if ((field_flags & 1) != 0) {
            const kind_val: plist.Value = switch (cursor.nextByte() % 3) {
                0 => .{ .string = "WIRTypeJavaScript" },
                1 => .{ .string = "WIRTypeWeb" },
                else => .{ .integer = 1 },
            };
            try fields.append(allocator, .{ .key = "WIRTypeKey", .value = kind_val });
        }
        if ((field_flags & 2) != 0) {
            const title_val: plist.Value = if ((cursor.nextByte() & 3) == 0)
                .{ .boolean = true }
            else
                .{ .string = try buildUtf8String(allocator, cursor, 12) };
            try fields.append(allocator, .{ .key = "WIRTitleKey", .value = title_val });
        }
        entry.value = if ((field_flags & 4) != 0)
            .{ .dict = try fields.toOwnedSlice(allocator) }
        else
            .{ .string = "bad-entry" };
    }
    const root = try allocator.alloc(plist.Entry, 2);
    root[0] = .{ .key = "WIRApplicationIdentifierKey", .value = .{ .string = app_id } };
    root[1] = .{
        .key = "WIRListingKey",
        .value = if ((cursor.nextByte() & 7) == 0)
            .{ .array = &.{} }
        else
            .{ .dict = page_entries },
    };
    return .{ .dict = root };
}

fn fuzzWirDiscoveryMatch(_: void, smith: *std.testing.Smith) !void {
    var buf: [1024]u8 = undefined;
    const len = smith.slice(&buf);
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const allocator = arena.allocator();

    const raw = buf[0..len];
    var info: plist.Value = undefined;
    var application: []const u8 = "PID:1234";
    var wanted: []const u8 = "main";
    var wanted_opt: ?[]const u8 = wanted;

    if (raw.len >= plist.header_size and std.mem.eql(u8, raw[0..plist.header_size], "bplist00")) {
        info = plist.parse(allocator, raw) catch return;
    } else {
        var cursor = ByteCursor{ .data = raw };
        const use_wanted = (cursor.nextByte() & 1) != 0;
        const app_choice = cursor.nextByte() % 3;
        const want_choice = cursor.nextByte() % 3;
        const built = try buildWirInfo(allocator, &cursor);
        const encoded = try plist.encode(allocator, built);
        info = try plist.parse(allocator, encoded);

        if (app_choice == 0) {
            application = info.getString("WIRApplicationIdentifierKey") orelse "PID:1234";
        } else if (app_choice == 1) {
            application = "";
        } else {
            application = try buildUtf8String(allocator, &cursor, 12);
        }

        if (want_choice == 0) {
            wanted = "main";
        } else if (want_choice == 1) {
            wanted = "";
        } else {
            wanted = try buildUtf8String(allocator, &cursor, 12);
        }
        wanted_opt = if (use_wanted) wanted else null;
    }

    const complete_snapshot = wir_discovery_match.isCompleteApplicationSnapshot(info);
    const complete_listing = wir_discovery_match.isCompleteApplicationListing(info);

    var candidates: std.ArrayListUnmanaged(wir_discovery_match.ApplicationCandidate) = .empty;
    try wir_discovery_match.collectApplications(allocator, &candidates, info, wanted_opt);
    const same_apps = try wir_discovery_match.sameApplications(allocator, info, candidates.items, wanted);
    if (!complete_snapshot) {
        try std.testing.expect(!same_apps);
    } else if (wanted_opt != null) {
        try std.testing.expect(same_apps);
    }

    const found_page = wir_discovery_match.findPage(info, application, wanted_opt);
    if (wir_discovery_match.findUniquePage(info, application, wanted)) |unique_opt| {
        if (application.len > 0) {
            try std.testing.expect(complete_listing);
        }
        if (unique_opt) |unique| {
            try std.testing.expect(unique.page >= 0);
            try std.testing.expectEqualStrings(wanted, unique.title);
            const matched = wir_discovery_match.findPage(info, application, wanted) orelse return error.TestUnexpectedResult;
            try std.testing.expectEqual(unique.page, matched.page);
            try std.testing.expectEqualStrings(unique.title, matched.title);

            const sel = wir_discovery_match.StrictSelection{
                .app = .{
                    .id = try allocator.dupe(u8, application),
                    .name = try allocator.dupe(u8, wanted),
                },
                .page = unique.page,
            };
            try std.testing.expect(wir_discovery_match.sameTarget(sel, sel));
        }
    } else |_| {}

    _ = found_page;
    _ = wir_discovery_match.processId(application);
}

test "fuzz webkit_to_cdp: plist.parse rejects malformed binary plists without panic or leak" {
    try std.testing.fuzz({}, fuzzPlistParse, .{
        .corpus = &.{
            seed(""),
            seed("bplist00"),
            seed("not-a-plist"),
            // Valid dict {"a": "b"}.
            seed(&[_]u8{
                0x62, 0x70, 0x6c, 0x69, 0x73, 0x74, 0x30, 0x30, 0xd1, 0x01, 0x02, 0x51, 0x61, 0x51, 0x62, 0x08,
                0x0b, 0x0d, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
                0x00, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
                0x00, 0x0f,
            }),
            // Truncated array declaring a huge element count.
            seed(&[_]u8{
                'b',  'p',  'l',  'i',  's',  't',  '0',  '0',
                0xaf, 0x13, 0x7f, 0xff, 0xff, 0xff, 0xff, 0xff,
                0xff, 0xff, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00,
                0x00, 0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00,
                0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00,
                0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
                0x00, 0x00, 0x12,
            }),
            // Single-object fixtures covering edge cases and all value tags.
            singleObjectSeed(&.{0x00}), // null
            singleObjectSeed(&.{0x09}), // true
            singleObjectSeed(&.{ 0x13, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF }), // -1
            singleObjectSeed(&.{ 0x22, 0x3F, 0xC0, 0x00, 0x00 }), // f32 1.5
            singleObjectSeed(&.{ 0x33, 0x40, 0x45, 0x40, 0x00, 0x00, 0x00, 0x00, 0x00 }), // date 42.5
            singleObjectSeed(&.{ 0x51, 0x80 }), // invalid non-ASCII 0x5 string
            singleObjectSeed(&.{ 0x62, 0xD8, 0x3D, 0xDE, 0x80 }), // valid UTF-16BE surrogate pair
            singleObjectSeed(&.{ 0x61, 0xD8, 0x00 }), // lone high surrogate
            singleObjectSeed(&.{ 0x61, 0xDC, 0x00 }), // lone low surrogate
            singleObjectSeed(&.{ 0x81, 0x01, 0x02 }), // valid 2-byte UID
            singleObjectSeed(&.{ 0x88, 1, 2, 3, 4, 5, 6, 7, 8, 9 }), // oversized UID
            singleObjectSeed(&.{ 0xA1, 0x00 }), // self-cycle triggering DepthLimit
        },
    });
}

test "fuzz webkit_to_cdp: plist encode-decode round-trip for structured values" {
    try std.testing.fuzz({}, fuzzPlistRoundTrip, .{
        .corpus = &.{
            seed(""),
            seed(&.{ 0, 1 }), // bool true
            seed(&.{ 1, 3, 0x80, 0, 0, 0, 0, 0, 0, 0 }), // i64 minInt
            seed(&.{ 2, 16, 0x03, 'a', 'b', 'c', 0x02, 'x', 'y', 'z' }), // UTF-8 string
            seed(&.{ 3, 5, 0, 1, 2, 3, 4 }), // binary data
            seed(&.{ 4, 3, 0, 1, 1, 1, 42, 2, 3, 'h', 'i', '!' }), // array
            seed(&.{ 5, 2, 1, 'k', 0, 1, 3, 'u', 't', 'f', 2, 2, 0x00, 0x01 }), // dict
        },
    });
}

test "fuzz webkit_to_cdp: cdp_json_scan handles arbitrary JSON fragments" {
    try std.testing.fuzz({}, fuzzCdpJsonScan, .{
        .corpus = &.{
            seed(""),
            seed(&.{ 0x03, 0, 0, 0, 0, 0, 0, 0, 10, 0, 0, 0, 0, 0, 0, 0, 20, 0, 0, 0, 0, 0, 0, 0, 50 }),
            // Clock arithmetic overflow boundary (i64 minInt/maxInt, u64 maxInt).
            seed(&.{
                0x03,
                0x80, 0, 0, 0, 0, 0, 0, 0, // started_ms = minInt
                0x7f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, // now_ms = maxInt
                0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, // timeout_ms = maxInt
                0x00, 0,    0,    0,    0,    0,    0,    0x10,
                0x7f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
                0,    0,    0,    0,    0,    0,    0,    0,
                0,
            }),
            jsonSeed(0, "{\"method\":\"Debugger.paused\",\"params\":{}}"),
            jsonSeed(0, "{\"id\":42,\"result\":{}}"),
            jsonSeed(0, "{\"id\":1,\"id\":2,\"result\":{}}"),
            jsonSeed(0, "{\"method\":\"Debugger.p\\u0061used\"}"),
            jsonSeed(0, "{\"method\":[1,2,3],\"id\":10}"),
            jsonSeed(0, "{\"expression\":\"1+1\",\"silent\":true,\"contextId\":1}"),
            jsonSeed(4, "{\"maxDepth\":8,\"condition\":\"x>0\"}"),
            jsonSeed(5, "{\"url\":\"app.js\",\"lineNumber\":1,\"condition\":\"x>0\"}"),
            jsonSeed(0, "{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{}"),
            jsonSeed(0, "{\"id\":18446744073709551615}"),
            jsonSeed(0, "{\"truncated\":\""),
        },
    });
}

test "fuzz webkit_to_cdp: wir_discovery_match handles arbitrary listing dictionaries" {
    try std.testing.fuzz({}, fuzzWirDiscoveryMatch, .{
        .corpus = &.{
            seed(""),
            seed(&.{ 1, 0, 0, 0, 2, 1, 'a', 2, 0, 0, 0, 1, 'b', 2, 0, 0 }),
            seed(&.{ 0, 0, 0, 1, 3, 'a', 'p', 'p', 2, 0, 7, 1, 'm', 'a', 'i', 'n' }),
            seed(&.{ 1, 1, 0, 1, 3, 'P', 'I', 'D', 2, 0, 7, 0, 7, 1, 'm', 'a', 'i', 'n', 1, 7, 0, 7, 1, 'x' }),
            // Valid non-WIR dict {"a": "b"}.
            seed(&[_]u8{
                0x62, 0x70, 0x6c, 0x69, 0x73, 0x74, 0x30, 0x30, 0xd1, 0x01, 0x02, 0x51, 0x61, 0x51, 0x62, 0x08,
                0x0b, 0x0d, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
                0x00, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
                0x00, 0x0f,
            }),
            // Malformed bplist header.
            seed("bplist00bad"),
        },
    });
}
