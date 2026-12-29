const std = @import("std");

pub fn build(b: *std.Build) void {
    const target = b.standardTargetOptions(.{});
    const optimize = b.standardOptimizeOption(.{});
    const tsan = b.option(bool, "tsan", "Build tests with ThreadSanitizer") orelse false;
    const state_tcas_enabled = b.option(bool, "state-tcas", "Enable state_tcas model exploration and TLA+/ITF replay tests") orelse false;

    const cdp_transport_dep = b.dependency("cdp_transport", .{
        .target = target,
        .optimize = optimize,
        .tsan = tsan,
    });
    const cdp_transport_mod = cdp_transport_dep.module("cdp_transport");
    // Share the exact wake_loop module instance compiled into cdp_transport to avoid duplicate module roots.
    const wake_loop_mod = cdp_transport_mod.import_table.get("wake_loop") orelse
        @panic("cdp_transport module must re-export wake_loop");

    const lib_mod = b.addModule("webkit_to_cdp", .{
        .root_source_file = b.path("src/root.zig"),
        .target = target,
        .optimize = optimize,
        .link_libc = true,
        .sanitize_thread = if (tsan) true else null,
        .imports = &.{
            .{ .name = "cdp_transport", .module = cdp_transport_mod },
            .{ .name = "wake_loop", .module = wake_loop_mod },
        },
    });

    const exe = b.addExecutable(.{
        .name = "webkit-to-cdp",
        .root_module = b.createModule(.{
            .root_source_file = b.path("src/main.zig"),
            .target = target,
            .optimize = optimize,
            .link_libc = true,
            .sanitize_thread = if (tsan) true else null,
            .imports = &.{
                .{ .name = "cdp_transport", .module = cdp_transport_mod },
                .{ .name = "wake_loop", .module = wake_loop_mod },
            },
        }),
    });
    b.installArtifact(exe);

    const run = b.addRunArtifact(exe);
    run.step.dependOn(b.getInstallStep());
    run.addPassthruArgs();
    b.step("run", "Run webkit-to-cdp").dependOn(&run.step);

    const lib_tests = b.addTest(.{ .root_module = lib_mod });
    const run_lib_tests = b.addRunArtifact(lib_tests);

    const exe_tests = b.addTest(.{ .root_module = exe.root_module });
    const run_exe_tests = b.addRunArtifact(exe_tests);

    const test_step = b.step("test", "Run plist, WebKit Inspector Relay, CDP bridge, and CLI tests");
    test_step.dependOn(&run_lib_tests.step);
    test_step.dependOn(&run_exe_tests.step);

    const fuzz_tests = b.addTest(.{
        .root_module = lib_mod,
        .filters = &.{"fuzz "},
    });
    const run_fuzz_tests = b.addRunArtifact(fuzz_tests);
    b.step("fuzz", "Run fuzz seed tests").dependOn(&run_fuzz_tests.step);

    const test_state_tcas_step = b.step("test-state-tcas", "Run state_tcas model exploration and TLA+/ITF trace replay tests");
    if (state_tcas_enabled) {
        if (b.lazyDependency("state_tcas", .{
            .target = target,
            .optimize = optimize,
        })) |state_tcas_dep| {
            const state_tcas_tests = b.addTest(.{
                .root_module = b.createModule(.{
                    .root_source_file = b.path("src/state_tcas_bridge_harness.zig"),
                    .target = target,
                    .optimize = optimize,
                    .link_libc = true,
                    .sanitize_thread = if (tsan) true else null,
                    .imports = &.{
                        .{ .name = "webkit_to_cdp", .module = lib_mod },
                        .{ .name = "cdp_transport", .module = cdp_transport_mod },
                        .{ .name = "state_tcas", .module = state_tcas_dep.module("state_tcas") },
                    },
                }),
            });
            const run_state_tcas_tests = b.addRunArtifact(state_tcas_tests);
            run_state_tcas_tests.setCwd(b.path("."));
            test_state_tcas_step.dependOn(&run_state_tcas_tests.step);
        }
    } else {
        const fail_step = b.addFail("test-state-tcas requires -Dstate-tcas=true");
        test_state_tcas_step.dependOn(&fail_step.step);
    }

    const check_tests = b.step("check-tests", "Compile library, CLI, and tests for the selected target");
    check_tests.dependOn(&lib_tests.step);
    check_tests.dependOn(&exe_tests.step);
    check_tests.dependOn(&exe.step);

    const fmt = b.addFmt(.{
        .paths = &.{
            b.path("src"),
            b.path("build.zig"),
            b.path("build.zig.zon"),
        },
        .check = false,
    });
    b.step("fmt", "Format Zig sources and manifests").dependOn(&fmt.step);

    const test_fmt = b.addFmt(.{
        .paths = &.{
            b.path("src"),
            b.path("build.zig"),
            b.path("build.zig.zon"),
        },
        .check = true,
    });
    b.step("test-fmt", "Check Zig formatting").dependOn(&test_fmt.step);
}
