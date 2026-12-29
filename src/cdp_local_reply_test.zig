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

test "CDP 1.3 required fields are filled on scriptParsed, getProperties, and merged scopes while non-empty setBlackboxPatterns fails explicitly" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    var harness = try test_support.Harness.create(arena.allocator());
    defer harness.deinit();
    harness.bridge.openSession(1);

    harness.bridge.onMessage(1, "{\"id\":19,\"method\":\"Debugger.setBlackboxPatterns\",\"params\":{\"patterns\":[]}}");
    harness.bridge.onMessage(1, "{\"id\":20,\"method\":\"Debugger.setBlackboxPatterns\",\"params\":{\"patterns\":[\"vendor\"]}}");
    harness.bridge.onMessage(1, "{\"id\":21,\"method\":\"Runtime.getProperties\",\"params\":{\"objectId\":\"o1\"}}");

    const commands = try harness.relay.commands(arena.allocator());
    try std.testing.expectEqual(@as(usize, 1), commands.items.len);
    const props_req = (try std.json.parseFromSlice(std.json.Value, arena.allocator(), commands.items[0], .{})).value.object;
    const props_relay_id = props_req.get("id").?.integer;

    harness.bridge.deliver(try std.fmt.allocPrint(arena.allocator(), "{{\"id\":{d},\"result\":{{\"properties\":[{{\"name\":\"proto\"}}]}}}}", .{props_relay_id}));
    harness.bridge.deliver("{\"method\":\"Debugger.scriptParsed\",\"params\":{\"scriptId\":\"9\",\"url\":\"app.js\",\"executionContextId\":42,\"startLine\":0,\"startColumn\":0,\"endLine\":1,\"endColumn\":0}}");

    try std.testing.expectEqual(@as(usize, 4), harness.frontend.count());
    const bb_empty = (try std.json.parseFromSlice(std.json.Value, arena.allocator(), harness.frontend.sent.items[0].json, .{})).value.object;
    try std.testing.expectEqual(@as(usize, 0), bb_empty.get("result").?.object.count());

    const bb_non_empty = (try std.json.parseFromSlice(std.json.Value, arena.allocator(), harness.frontend.sent.items[1].json, .{})).value.object;
    try std.testing.expectEqual(@as(i64, -32601), bb_non_empty.get("error").?.object.get("code").?.integer);

    const props_reply = (try std.json.parseFromSlice(std.json.Value, arena.allocator(), harness.frontend.sent.items[2].json, .{})).value.object;
    const desc = props_reply.get("result").?.object.get("result").?.array.items[0].object;
    try std.testing.expectEqual(false, desc.get("enumerable").?.bool);
    try std.testing.expectEqual(false, desc.get("configurable").?.bool);

    const script_ev = (try std.json.parseFromSlice(std.json.Value, arena.allocator(), harness.frontend.sent.items[3].json, .{})).value.object;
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
    const merged_reply = (try std.json.parseFromSlice(std.json.Value, arena.allocator(), harness.frontend.sent.items[4].json, .{})).value.object;
    const merged_items = merged_reply.get("result").?.object.get("result").?.array.items;
    try std.testing.expectEqual(@as(usize, 2), merged_items.len);
    try std.testing.expectEqual(true, merged_items[0].object.get("enumerable").?.bool);
    try std.testing.expectEqual(false, merged_items[0].object.get("configurable").?.bool);
    try std.testing.expectEqual(false, merged_items[1].object.get("enumerable").?.bool);
    try std.testing.expectEqual(false, merged_items[1].object.get("configurable").?.bool);
}
