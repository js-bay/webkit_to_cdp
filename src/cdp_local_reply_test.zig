const std = @import("std");
const test_support = @import("cdp_test.zig");

test "local replies preserve request ids and fixed result values" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    var harness = try test_support.Harness.create(arena.allocator());
    defer harness.deinit();
    harness.bridge.openSession(1);

    harness.bridge.onMessage(1, "{\"id\":\"local\\\"id\",\"method\":\"Schema.getDomains\"}");
    harness.bridge.onMessage(1, "{\"id\":12.5,\"method\":\"Target.setAutoAttach\"}");
    harness.bridge.onMessage(1, "{\"id\":-8,\"method\":\"Runtime.getHeapUsage\"}");

    try std.testing.expectEqual(@as(usize, 3), harness.frontend.count());
    for (harness.frontend.sent.items, 0..) |entry, index| {
        const parsed = try std.json.parseFromSlice(std.json.Value, arena.allocator(), entry.json, .{});
        const object = parsed.value.object;
        const id = object.get("id").?;
        const result = object.get("result").?.object;
        switch (index) {
            0 => {
                try std.testing.expectEqualStrings("local\"id", id.string);
                const domains = result.get("domains").?.array;
                try std.testing.expectEqual(@as(usize, 0), domains.items.len);
            },
            1 => {
                try std.testing.expectEqual(@as(f64, 12.5), id.float);
                try std.testing.expectEqual(@as(usize, 0), result.count());
            },
            2 => {
                try std.testing.expectEqual(@as(i64, -8), id.integer);
                try std.testing.expectEqual(@as(i64, 0), result.get("usedSize").?.integer);
                try std.testing.expectEqual(@as(i64, 0), result.get("totalSize").?.integer);
            },
            else => unreachable,
        }
    }
}

test "schema-aligned translation maps setAsyncCallStackDepth, functionName scope, and paused reasons" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    var harness = try test_support.Harness.create(arena.allocator());
    defer harness.deinit();
    harness.bridge.openSession(1);

    harness.bridge.onMessage(1, "{\"id\":10,\"method\":\"Debugger.setAsyncCallStackDepth\",\"params\":{\"maxDepth\":16}}");
    harness.bridge.onMessage(1, "{\"id\":11,\"method\":\"Runtime.evaluate\",\"params\":{\"expression\":\"1\",\"REPLMode\":true}}");

    const commands = try harness.relay.commands(arena.allocator());
    try std.testing.expectEqual(@as(usize, 2), commands.items.len);
    const async_cmd = (try std.json.parseFromSlice(std.json.Value, arena.allocator(), commands.items[0], .{})).value.object;
    try std.testing.expectEqualStrings("Debugger.setAsyncStackTraceDepth", async_cmd.get("method").?.string);
    try std.testing.expectEqual(@as(i64, 16), async_cmd.get("params").?.object.get("depth").?.integer);
    try std.testing.expect(async_cmd.get("params").?.object.get("maxDepth") == null);

    const eval_cmd = (try std.json.parseFromSlice(std.json.Value, arena.allocator(), commands.items[1], .{})).value.object;
    try std.testing.expect(eval_cmd.get("params").?.object.get("REPLMode") == null);

    harness.bridge.deliver("{\"method\":\"Debugger.paused\",\"params\":{\"reason\":\"Listener\",\"callFrames\":[{\"callFrameId\":\"f1\",\"functionName\":\"fn\",\"location\":{\"scriptId\":\"1\",\"lineNumber\":0,\"columnNumber\":0},\"scopeChain\":[{\"type\":\"functionName\",\"object\":{\"type\":\"object\",\"objectId\":\"s1\"}}]}]}}");
    harness.bridge.deliver("{\"method\":\"Debugger.paused\",\"params\":{\"reason\":\"Microtask\",\"callFrames\":[{\"callFrameId\":\"f2\",\"functionName\":\"fn\",\"location\":{\"scriptId\":\"1\",\"lineNumber\":0,\"columnNumber\":0},\"scopeChain\":[]}]}}");

    try std.testing.expectEqual(@as(usize, 2), harness.frontend.count());
    const ev1 = (try std.json.parseFromSlice(std.json.Value, arena.allocator(), harness.frontend.sent.items[0].json, .{})).value.object;
    try std.testing.expectEqualStrings("EventListener", ev1.get("params").?.object.get("reason").?.string);
    const scope_type = ev1.get("params").?.object.get("callFrames").?.array.items[0].object.get("scopeChain").?.array.items[0].object.get("type").?.string;
    try std.testing.expectEqualStrings("closure", scope_type);

    const ev2 = (try std.json.parseFromSlice(std.json.Value, arena.allocator(), harness.frontend.sent.items[1].json, .{})).value.object;
    try std.testing.expectEqualStrings("other", ev2.get("params").?.object.get("reason").?.string);
    const frame2_url = ev2.get("params").?.object.get("callFrames").?.array.items[0].object.get("url").?.string;
    try std.testing.expectEqualStrings("", frame2_url);
}

test "CDP 1.3 required fields are filled on scriptParsed, getProperties, and merged scopes" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    var harness = try test_support.Harness.create(arena.allocator());
    defer harness.deinit();
    harness.bridge.openSession(1);

    harness.bridge.onMessage(1, "{\"id\":21,\"method\":\"Runtime.getProperties\",\"params\":{\"objectId\":\"o1\"}}");

    const commands = try harness.relay.commands(arena.allocator());
    try std.testing.expectEqual(@as(usize, 1), commands.items.len);
    const props_req = (try std.json.parseFromSlice(std.json.Value, arena.allocator(), commands.items[0], .{})).value.object;
    const props_relay_id = props_req.get("id").?.integer;

    harness.bridge.deliver(try std.fmt.allocPrint(arena.allocator(), "{{\"id\":{d},\"result\":{{\"properties\":[{{\"name\":\"proto\"}}]}}}}", .{props_relay_id}));
    harness.bridge.deliver("{\"method\":\"Debugger.scriptParsed\",\"params\":{\"scriptId\":\"9\",\"url\":\"app.js\",\"executionContextId\":42,\"startLine\":0,\"startColumn\":0,\"endLine\":1,\"endColumn\":0}}");

    try std.testing.expectEqual(@as(usize, 2), harness.frontend.count());
    const props_reply = (try std.json.parseFromSlice(std.json.Value, arena.allocator(), harness.frontend.sent.items[0].json, .{})).value.object;
    const desc = props_reply.get("result").?.object.get("result").?.array.items[0].object;
    try std.testing.expectEqual(false, desc.get("enumerable").?.bool);
    try std.testing.expectEqual(false, desc.get("configurable").?.bool);

    const script_ev = (try std.json.parseFromSlice(std.json.Value, arena.allocator(), harness.frontend.sent.items[1].json, .{})).value.object;
    const params = script_ev.get("params").?.object;
    try std.testing.expectEqual(@as(i64, 1), params.get("executionContextId").?.integer);
    try std.testing.expectEqualStrings("", params.get("hash").?.string);
    try std.testing.expectEqualStrings("", params.get("buildId").?.string);

    // Merged scope getProperties must also fill required descriptor booleans while preserving explicit true values.
    harness.bridge.recordScopeMerge("local-1", "block-1");
    harness.bridge.onMessage(1, "{\"id\":22,\"method\":\"Runtime.getProperties\",\"params\":{\"objectId\":\"local-1\"}}");
    const merge_commands = try harness.relay.commands(arena.allocator());
    try std.testing.expectEqual(@as(usize, 3), merge_commands.items.len);
    const m1 = (try std.json.parseFromSlice(std.json.Value, arena.allocator(), merge_commands.items[1], .{})).value.object.get("id").?.integer;
    const m2 = (try std.json.parseFromSlice(std.json.Value, arena.allocator(), merge_commands.items[2], .{})).value.object.get("id").?.integer;
    harness.bridge.deliver(try std.fmt.allocPrint(arena.allocator(), "{{\"id\":{d},\"result\":{{\"properties\":[{{\"name\":\"a\",\"enumerable\":true}}]}}}}", .{m1}));
    harness.bridge.deliver(try std.fmt.allocPrint(arena.allocator(), "{{\"id\":{d},\"result\":{{\"properties\":[{{\"name\":\"b\"}}]}}}}", .{m2}));
    const merged_reply = (try std.json.parseFromSlice(std.json.Value, arena.allocator(), harness.frontend.sent.items[2].json, .{})).value.object;
    const merged_items = merged_reply.get("result").?.object.get("result").?.array.items;
    try std.testing.expectEqual(@as(usize, 2), merged_items.len);
    try std.testing.expectEqual(true, merged_items[0].object.get("enumerable").?.bool);
    try std.testing.expectEqual(false, merged_items[0].object.get("configurable").?.bool);
    try std.testing.expectEqual(false, merged_items[1].object.get("enumerable").?.bool);
    try std.testing.expectEqual(false, merged_items[1].object.get("configurable").?.bool);
}

const Harness = test_support.Harness;
const success = "{\"result\":{}}";

fn setPatterns(h: *Harness, id: i64, patterns: []const u8) !void {
    const request = try std.fmt.allocPrint(h.allocator, "{{\"id\":{d},\"method\":\"Debugger.setBlackboxPatterns\",\"params\":{{\"patterns\":{s}}}}}", .{ id, patterns });
    h.bridge.onMessage(1, request);
}

fn expectResult(h: *Harness, id: i64) !void {
    const reply = (try h.frontend.replyFor(h.allocator, id)) orelse return error.MissingReply;
    try std.testing.expectEqual(@as(usize, 0), reply.object.get("result").?.object.count());
}

fn expectError(h: *Harness, id: i64, code: i64) ![]const u8 {
    const reply = (try h.frontend.replyFor(h.allocator, id)) orelse return error.MissingReply;
    const err = reply.object.get("error").?.object;
    try std.testing.expectEqual(code, err.get("code").?.integer);
    return err.get("message").?.string;
}

fn expectBlackbox(h: *Harness, index: usize, url: []const u8, enabled: bool) !void {
    const commands = try h.relay.commands(h.allocator);
    try std.testing.expect(index < commands.items.len);
    const cmd = (try std.json.parseFromSlice(std.json.Value, h.allocator, commands.items[index], .{})).value.object;
    try std.testing.expectEqualStrings("Debugger.setShouldBlackboxURL", cmd.get("method").?.string);
    const params = cmd.get("params").?.object;
    try std.testing.expectEqualStrings(url, params.get("url").?.string);
    try std.testing.expectEqual(enabled, params.get("shouldBlackbox").?.bool);
    try std.testing.expect(params.get("caseSensitive").?.bool);
    try std.testing.expect(params.get("isRegex").?.bool);
}

test "blackbox rejects invalid parameters and oversized patterns without contacting the relay" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    var h = try Harness.create(arena.allocator());
    defer h.deinit();
    h.bridge.openSession(1);

    try setPatterns(&h, 1, "[]");
    try expectResult(&h, 1);
    var too_many: std.ArrayList(u8) = .empty;
    try too_many.appendSlice(h.allocator, "{\"patterns\":[");
    for (0..256) |_| try too_many.appendSlice(h.allocator, "\"a\",");
    try too_many.appendSlice(h.allocator, "\"b\"]}");
    var too_long: [4097]u8 = undefined;
    @memset(&too_long, 'a');
    const invalid = [_][]const u8{
        "[]",
        "{}",
        "{\"patterns\":null}",
        "{\"patterns\":[\"a\",1]}",
        "{\"patterns\":[],\"skipAnonymous\":0}",
        too_many.items,
        try std.fmt.allocPrint(h.allocator, "{{\"patterns\":[\"{s}\"]}}", .{&too_long}),
    };
    for (invalid, 2..) |params, index| {
        const id: i64 = @intCast(index);
        h.bridge.onMessage(1, try std.fmt.allocPrint(h.allocator, "{{\"id\":{d},\"method\":\"Debugger.setBlackboxPatterns\",\"params\":{s}}}", .{ id, params }));
        _ = try expectError(&h, id, -32602);
    }
    h.bridge.onMessage(1, "{\"id\":10,\"method\":\"Debugger.setBlackboxPatterns\",\"params\":{\"patterns\":[],\"skipAnonymous\":true}}");
    try std.testing.expectEqualStrings("skipAnonymous is not supported", try expectError(&h, 10, -32601));
    try std.testing.expectEqual(@as(usize, 0), h.relay.countOf(.data));
}

test "blackbox replaces only changed URLs and waits for every reply" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    var h = try Harness.create(arena.allocator());
    defer h.deinit();
    h.bridge.openSession(1);

    try setPatterns(&h, 1, "[\"a\\\\.js\",\"b\\\\.js\",\"a\\\\.js\"]");
    try std.testing.expectEqual(@as(usize, 2), h.relay.countOf(.data));
    try expectBlackbox(&h, 0, "a\\.js", true);
    try expectBlackbox(&h, 1, "b\\.js", true);
    try h.replyTo(1, success);
    try std.testing.expectEqual(@as(usize, 0), h.frontend.count());
    try setPatterns(&h, 2, "[]");
    _ = try expectError(&h, 2, -32000);
    try h.replyTo(0, success);
    try expectResult(&h, 1);
    try setPatterns(&h, 3, "[\"b\\\\.js\",\"a\\\\.js\"]");
    try expectResult(&h, 3);
    try std.testing.expectEqual(@as(usize, 2), h.relay.countOf(.data));

    try setPatterns(&h, 4, "[\"b\\\\.js\",\"c\\\\.js\"]");
    try expectBlackbox(&h, 2, "a\\.js", false);
    try expectBlackbox(&h, 3, "c\\.js", true);
    try h.replyTo(2, success);
    try h.replyTo(3, success);
    try expectResult(&h, 4);
    try setPatterns(&h, 5, "[]");
    try std.testing.expectEqual(@as(usize, 6), h.relay.countOf(.data));
    try expectBlackbox(&h, 4, "b\\.js", false);
    try expectBlackbox(&h, 5, "c\\.js", false);
    try h.replyTo(4, success);
    try h.replyTo(5, success);
    try expectResult(&h, 5);
    try std.testing.expectEqual(@as(usize, 5), h.frontend.count());
}

test "blackbox keeps only confirmed changes and reports the first relay error" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    var h = try Harness.create(arena.allocator());
    defer h.deinit();
    h.bridge.openSession(1);

    try setPatterns(&h, 1, "[\"valid\",\"foo([\",\"bad\"]");
    try h.replyTo(1, "{\"error\":{\"code\":-32001,\"message\":\"Invalid regex foo([\"}}");
    try h.replyTo(2, "{\"error\":{\"code\":-32000,\"message\":\"Later failure\"}}");
    try std.testing.expectEqual(@as(usize, 0), h.frontend.count());
    try h.replyTo(0, success);
    try std.testing.expectEqualStrings("Invalid regex foo([", try expectError(&h, 1, -32001));

    try setPatterns(&h, 2, "[]");
    try std.testing.expectEqual(@as(usize, 4), h.relay.countOf(.data));
    try expectBlackbox(&h, 3, "valid", false);
    try h.replyTo(3, "{\"error\":{\"code\":-32000,\"message\":\"Could not remove\"}}");
    _ = try expectError(&h, 2, -32000);
    try setPatterns(&h, 3, "[\"valid\"]");
    try expectResult(&h, 3);
    try std.testing.expectEqual(@as(usize, 4), h.relay.countOf(.data));
}

test "blackbox partial send failure releases unsent requests and retains confirmed changes" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    var h = try Harness.create(arena.allocator());
    defer h.deinit();
    h.bridge.openSession(1);
    h.relay.fail_send_containing = "unsent";
    try setPatterns(&h, 1, "[\"sent\",\"unsent\"]");
    try std.testing.expectEqual(@as(usize, 1), h.pendingCount());
    try h.replyTo(0, success);
    _ = try expectError(&h, 1, -32000);
    try std.testing.expectEqual(@as(usize, 0), h.pendingCount());
    try setPatterns(&h, 2, "[\"sent\"]");
    try expectResult(&h, 2);
    try std.testing.expectEqual(@as(usize, 1), h.relay.countOf(.data));
}

test "blackbox session teardown drops active URLs, pending changes and stored errors" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    for ([_]enum { close, disconnect, detach, deinit }{ .close, .disconnect, .detach, .deinit }) |action| {
        var h = try Harness.create(arena.allocator());
        defer h.deinit();
        h.bridge.openSession(1);
        try setPatterns(&h, 1, "[\"active\",\"invalid\",\"pending\"]");
        try h.replyTo(0, success);
        try h.replyTo(1, "{\"error\":{\"code\":-32000,\"message\":\"Invalid regex\"}}");
        switch (action) {
            .close => h.bridge.closeSession(1),
            .disconnect => {
                h.relay.disconnect.store(true, .release);
                try h.bridge.pump();
            },
            .detach => try std.testing.expect(h.bridge.sendExplicitDetach(1)),
            .deinit => continue,
        }
        try std.testing.expectEqual(@as(usize, 0), h.pendingCount());
        h.bridge.closeSession(1);
        h.bridge.openSession(1);
        try h.replyTo(2, success);
        try std.testing.expectEqual(@as(usize, 0), h.frontend.count());
        try setPatterns(&h, 2, "[]");
        try expectResult(&h, 2);
        try std.testing.expectEqual(@as(usize, 3), h.relay.countOf(.data));
    }
}

test "blackbox disable clears confirmed rules only after success and removes late additions" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    var h = try Harness.create(arena.allocator());
    defer h.deinit();
    h.bridge.openSession(1);
    try setPatterns(&h, 1, "[\"active\"]");
    try h.replyTo(0, success);
    h.bridge.onMessage(1, "{\"id\":2,\"method\":\"Debugger.disable\"}");
    try h.replyTo(1, "{\"error\":{\"code\":-32000,\"message\":\"Failed\"}}");
    try setPatterns(&h, 3, "[\"active\"]");
    try expectResult(&h, 3);
    try std.testing.expectEqual(@as(usize, 2), h.relay.countOf(.data));

    try setPatterns(&h, 4, "[\"active\",\"late\"]");
    h.bridge.onMessage(1, "{\"id\":5,\"method\":\"Debugger.disable\"}");
    try h.replyTo(3, success);
    try expectResult(&h, 5);
    try expectBlackbox(&h, 4, "active", false);
    try h.replyTo(2, success);
    try expectBlackbox(&h, 5, "late", false);
    try setPatterns(&h, 6, "[]");
    try expectResult(&h, 6);
    try std.testing.expectEqual(@as(usize, 6), h.relay.countOf(.data));
    h.bridge.closeSession(1);
    try std.testing.expectEqual(@as(usize, 0), h.pendingCount());
}

test "blackbox does not report success when copying the first relay error fails" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const support = @import("cdp_test_harness.zig");
    var allocator = support.FailOnceAllocator{ .backing = std.testing.allocator };
    var h = try Harness.createWithDurable(arena.allocator(), allocator.allocator());
    defer h.deinit();
    h.bridge.openSession(1);
    try setPatterns(&h, 1, "[\"bad\"]");
    const cdp = @import("cdp.zig");
    const Hook = struct {
        fn failNext(ctx: *anyopaque) void {
            const state: *support.FailOnceAllocator = @ptrCast(@alignCast(ctx));
            state.fail_at = state.allocations;
        }
    };
    cdp.test_pending_reply_hook_context = &allocator;
    cdp.test_pending_reply_hook = Hook.failNext;
    defer {
        cdp.test_pending_reply_hook = null;
        cdp.test_pending_reply_hook_context = null;
    }
    try h.replyTo(0, "{\"error\":{\"code\":-32001,\"message\":\"Invalid regex\"}}");
    try std.testing.expect(allocator.failed);
    _ = try expectError(&h, 1, -32001);
}

test "blackbox cleanup waits for an in-progress disable write before removing the rule" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    var h = try Harness.create(arena.allocator());
    defer h.deinit();
    h.bridge.openSession(1);
    try setPatterns(&h, 1, "[\"vendor\"]");
    try h.replyTo(0, success);
    h.relay.reply_during_disable = h.bridge;
    h.bridge.onMessage(1, "{\"id\":2,\"method\":\"Debugger.disable\"}");
    try expectResult(&h, 2);
    try expectBlackbox(&h, 2, "vendor", false);
    try setPatterns(&h, 3, "[\"vendor\"]");
    try expectBlackbox(&h, 3, "vendor", true);
    try h.replyTo(3, success);
    try h.replyTo(2, success);
    try expectResult(&h, 3);
    try setPatterns(&h, 4, "[\"vendor\"]");
    try expectResult(&h, 4);
    try std.testing.expectEqual(@as(usize, 4), h.relay.countOf(.data));
}

test "blackbox cleanup runs when an unrelated relay write finishes" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    var h = try Harness.create(arena.allocator());
    defer h.deinit();
    h.bridge.openSession(1);
    try setPatterns(&h, 1, "[\"vendor\"]");
    try h.replyTo(0, success);
    h.bridge.onMessage(1, "{\"id\":2,\"method\":\"Debugger.disable\"}");
    const commands = try h.relay.commands(h.allocator);
    const disable = (try std.json.parseFromSlice(std.json.Value, h.allocator, commands.items[1], .{})).value.object;
    const reply = try std.fmt.allocPrint(h.allocator, "{{\"id\":{d},\"result\":{{}}}}", .{disable.get("id").?.integer});
    h.relay.reply_during_evaluate = .{ .bridge = h.bridge, .json = reply };
    h.bridge.onMessage(1, "{\"id\":3,\"method\":\"Runtime.evaluate\",\"params\":{\"expression\":\"1\"}}");
    try expectResult(&h, 2);
    try expectBlackbox(&h, 3, "vendor", false);
}

test "evaluate replies normalize JSC unserializable numbers and bigint to unserializableValue" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    var h = try Harness.create(arena.allocator());
    defer h.deinit();
    h.bridge.openSession(1);

    const cases = [_]struct {
        id: i64,
        relay_reply: []const u8,
        expected_unserializable: ?[]const u8,
        expect_value_present: bool = false,
        thrown: bool = false,
    }{
        .{ .id = 1, .relay_reply = "{\"result\":{\"result\":{\"type\":\"number\",\"value\":0,\"description\":\"-0\"}}}", .expected_unserializable = "-0" },
        .{ .id = 2, .relay_reply = "{\"result\":{\"result\":{\"type\":\"number\",\"value\":null,\"description\":\"NaN\"}}}", .expected_unserializable = "NaN" },
        .{ .id = 3, .relay_reply = "{\"result\":{\"result\":{\"type\":\"number\",\"value\":null,\"description\":\"Infinity\"}}}", .expected_unserializable = "Infinity" },
        .{ .id = 4, .relay_reply = "{\"result\":{\"result\":{\"type\":\"number\",\"value\":null,\"description\":\"-Infinity\"}}}", .expected_unserializable = "-Infinity" },
        .{ .id = 5, .relay_reply = "{\"result\":{\"result\":{\"type\":\"bigint\",\"description\":\"1n\"}}}", .expected_unserializable = "1n" },
        .{ .id = 6, .relay_reply = "{\"result\":{\"result\":{\"type\":\"bigint\",\"description\":\"0n\"}}}", .expected_unserializable = "0n" },
        .{ .id = 7, .relay_reply = "{\"result\":{\"result\":{\"type\":\"bigint\",\"description\":\"-42n\"}}}", .expected_unserializable = "-42n" },
        .{ .id = 8, .relay_reply = "{\"result\":{\"result\":{\"type\":\"number\",\"value\":0,\"description\":\"0\"}}}", .expected_unserializable = null, .expect_value_present = true },
        .{ .id = 9, .relay_reply = "{\"result\":{\"result\":{\"type\":\"number\",\"value\":null,\"description\":\"NaN\"},\"wasThrown\":true}}", .expected_unserializable = "NaN", .thrown = true },
        .{ .id = 10, .relay_reply = "{\"result\":{\"result\":{\"type\":\"number\",\"unserializableValue\":\"-Infinity\",\"description\":\"NaN\"}}}", .expected_unserializable = "-Infinity" },
        .{ .id = 11, .relay_reply = "{\"result\":{\"result\":{\"type\":\"bigint\",\"value\":\"raw\",\"description\":\"123\"}}}", .expected_unserializable = null, .expect_value_present = true },
        .{ .id = 12, .relay_reply = "{\"result\":{\"result\":{\"type\":\"bigint\",\"value\":\"raw\",\"description\":\"1n...\"}}}", .expected_unserializable = null, .expect_value_present = true },
        .{ .id = 13, .relay_reply = "{\"result\":{\"result\":{\"type\":\"bigint\",\"value\":\"raw\",\"description\":\"-0n\"}}}", .expected_unserializable = null, .expect_value_present = true },
        .{ .id = 14, .relay_reply = "{\"result\":{\"result\":{\"type\":\"bigint\",\"value\":\"raw\",\"description\":\"01n\"}}}", .expected_unserializable = null, .expect_value_present = true },
    };

    for (cases, 0..) |case, idx| {
        const req = try std.fmt.allocPrint(h.allocator, "{{\"id\":{d},\"method\":\"Runtime.evaluate\",\"params\":{{\"expression\":\"x\"}}}}", .{case.id});
        h.bridge.onMessage(1, req);
        try h.replyTo(idx, case.relay_reply);
        const raw = h.frontend.sent.items[idx].json;
        const parsed = (try std.json.parseFromSlice(std.json.Value, h.allocator, raw, .{})).value.object;
        const result = parsed.get("result").?.object;
        const remote = result.get("result").?.object;
        if (case.expected_unserializable) |want| {
            try std.testing.expectEqualStrings(want, remote.get("unserializableValue").?.string);
            try std.testing.expect(remote.get("value") == null);
        } else {
            try std.testing.expect(remote.get("unserializableValue") == null);
            try std.testing.expectEqual(case.expect_value_present, remote.get("value") != null);
        }
        if (case.thrown) {
            const exception = result.get("exceptionDetails").?.object.get("exception").?.object;
            try std.testing.expectEqualStrings("NaN", exception.get("unserializableValue").?.string);
            try std.testing.expect(exception.get("value") == null);
        }
    }
}

test "getProperties normalizes unserializable values on direct and merged scope paths" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    var h = try Harness.create(arena.allocator());
    defer h.deinit();
    h.bridge.openSession(1);

    // Direct Runtime.getProperties path.
    h.bridge.onMessage(1, "{\"id\":101,\"method\":\"Runtime.getProperties\",\"params\":{\"objectId\":\"obj-1\"}}");
    const direct_cmds = try h.relay.commands(arena.allocator());
    const direct_id = (try std.json.parseFromSlice(std.json.Value, arena.allocator(), direct_cmds.items[0], .{})).value.object.get("id").?.integer;
    h.bridge.deliver(try std.fmt.allocPrint(
        arena.allocator(),
        "{{\"id\":{d},\"result\":{{\"properties\":[{{\"name\":\"n\",\"value\":{{\"type\":\"number\",\"value\":null,\"description\":\"NaN\"}}}}]}}}}",
        .{direct_id},
    ));
    const direct_reply = (try h.frontend.replyFor(arena.allocator(), 101)) orelse return error.MissingReply;
    const direct_val = direct_reply.object.get("result").?.object.get("result").?.array.items[0].object.get("value").?.object;
    try std.testing.expectEqualStrings("NaN", direct_val.get("unserializableValue").?.string);
    try std.testing.expect(direct_val.get("value") == null);

    // Merged scope Runtime.getProperties path.
    h.bridge.recordScopeMerge("local-u", "block-u");
    h.bridge.onMessage(1, "{\"id\":102,\"method\":\"Runtime.getProperties\",\"params\":{\"objectId\":\"local-u\"}}");
    const merge_cmds = try h.relay.commands(arena.allocator());
    const m1 = (try std.json.parseFromSlice(std.json.Value, arena.allocator(), merge_cmds.items[1], .{})).value.object.get("id").?.integer;
    const m2 = (try std.json.parseFromSlice(std.json.Value, arena.allocator(), merge_cmds.items[2], .{})).value.object.get("id").?.integer;
    h.bridge.deliver(try std.fmt.allocPrint(
        arena.allocator(),
        "{{\"id\":{d},\"result\":{{\"properties\":[{{\"name\":\"negZero\",\"value\":{{\"type\":\"number\",\"value\":0,\"description\":\"-0\"}}}}]}}}}",
        .{m1},
    ));
    h.bridge.deliver(try std.fmt.allocPrint(
        arena.allocator(),
        "{{\"id\":{d},\"result\":{{\"properties\":[{{\"name\":\"big\",\"value\":{{\"type\":\"bigint\",\"description\":\"9n\"}}}}]}}}}",
        .{m2},
    ));
    const merged_reply = (try h.frontend.replyFor(arena.allocator(), 102)) orelse return error.MissingReply;
    const merged_items = merged_reply.object.get("result").?.object.get("result").?.array.items;
    try std.testing.expectEqual(@as(usize, 2), merged_items.len);
    const neg_zero = merged_items[0].object.get("value").?.object;
    try std.testing.expectEqualStrings("-0", neg_zero.get("unserializableValue").?.string);
    try std.testing.expect(neg_zero.get("value") == null);
    const big = merged_items[1].object.get("value").?.object;
    try std.testing.expectEqualStrings("9n", big.get("unserializableValue").?.string);
    try std.testing.expect(big.get("value") == null);
}
