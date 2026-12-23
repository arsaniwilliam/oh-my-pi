import * as fs from "node:fs";
import * as path from "node:path";
import * as utils from "@oh-my-pi/pi-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import {
	resolveCliEntryCmd,
	resolveExecutablePath,
	resolveRestartCmd,
	resolveWorkerSpawnCmd,
} from "../src/subprocess/worker-client";

describe("executable fallback on unlinked binary", () => {
	const originalExecPathDesc = Object.getOwnPropertyDescriptor(process, "execPath");
	const originalArgv0Desc = Object.getOwnPropertyDescriptor(process, "argv0");
	let originalRestartLauncher: string | undefined;

	beforeEach(() => {
		originalRestartLauncher = process.env.OMP_RESTART_LAUNCHER;
		delete process.env.OMP_RESTART_LAUNCHER;
	});

	afterEach(() => {
		vi.restoreAllMocks();
		if (originalRestartLauncher === undefined) {
			delete process.env.OMP_RESTART_LAUNCHER;
		} else {
			process.env.OMP_RESTART_LAUNCHER = originalRestartLauncher;
		}
		if (originalExecPathDesc) {
			Object.defineProperty(process, "execPath", originalExecPathDesc);
		}
		if (originalArgv0Desc) {
			Object.defineProperty(process, "argv0", originalArgv0Desc);
		}
	});

	function setProcessProp(prop: "execPath" | "argv0", value: string): void {
		Object.defineProperty(process, prop, {
			value,
			writable: true,
			enumerable: true,
			configurable: true,
		});
	}

	const root = process.platform === "win32" ? "C:" : "";
	const running = `${root}/opt/Cellar/omp/18.1.8/bin/omp`;
	const launcher = `${root}/opt/bin/omp`;
	const fromPath = `${root}/usr/local/bin/omp`;
	const custom = `${root}/usr/local/bin/my-omp`;

	function stubLaunch(argv0: string, executable: string[], commands: Record<string, string> = {}, compiled = true) {
		setProcessProp("execPath", running);
		setProcessProp("argv0", argv0);
		vi.spyOn(utils, "isCompiledBinary").mockReturnValue(compiled);
		vi.spyOn(utils, "isExecutable").mockImplementation(file => executable.includes(file));
		return vi.spyOn(utils, "$which").mockImplementation(name => commands[name] ?? null);
	}

	it.each<[string, string, string[], Record<string, string>, string]>([
		["healthy binary", "omp", [running], {}, running],
		["absolute launcher", launcher, [launcher, fromPath], { omp: fromPath }, launcher],
		["non-executable launcher", launcher, [fromPath], { omp: fromPath }, fromPath],
		["generic PATH fallback", "omp", [fromPath], { omp: fromPath }, fromPath],
		["custom launch name", "my-omp", [custom], { "my-omp": custom }, custom],
		["no fallback candidate", "omp", [], {}, running],
	])("selects the entry point and worker binary for %s", (_case, argv0, executable, commands, expected) => {
		const which = stubLaunch(argv0, executable, commands);
		expect(resolveCliEntryCmd()).toEqual([expected]);
		expect(resolveWorkerSpawnCmd("__omp_worker_test")).toEqual({ cmd: [expected, "__omp_worker_test"] });
		if (executable.includes(running)) expect(which).not.toHaveBeenCalled();
	});

	it("does not resolve a relative argv0 against the current directory", () => {
		stubLaunch("./omp", [path.resolve("./omp")]);
		expect(resolveExecutablePath()).toBe(running);
	});

	it("does not look up a Windows drive-relative argv0 as a bare command", () => {
		const which = stubLaunch("C:omp", []);
		expect(resolveExecutablePath()).toBe(running);
		expect(which.mock.calls.map(([name]) => name)).toEqual(["omp"]);
	});

	it("does not perform fallback lookup for a noncompiled process", () => {
		const which = stubLaunch("omp", [], { omp: fromPath }, false);
		expect(resolveExecutablePath()).toBe(running);
		expect(which).not.toHaveBeenCalled();
	});

	it.skipIf(process.platform !== "linux")(
		"spawns a sameBuild worker from the running build, not the one renamed over the binary",
		() => {
			using dir = utils.TempDir.createSync("omp-worker-running-build-");
			const omp = path.join(dir.path(), "omp");
			const upgrade = path.join(dir.path(), "omp.new");
			// A private copy of this runtime stands in for the running compiled omp.
			fs.copyFileSync(process.execPath, omp);
			fs.writeFileSync(upgrade, "#!/bin/sh\necho installed build\n", { mode: 0o755 });
			const probe = `import { resolveWorkerSpawnCmd } from ${JSON.stringify(path.join(import.meta.dir, "../src/subprocess/worker-client"))};
const [intact] = resolveWorkerSpawnCmd("__omp_worker_probe", { sameBuild: true }).cmd;
console.log("intact:" + (intact === process.execPath));
require("node:fs").renameSync(${JSON.stringify(upgrade)}, ${JSON.stringify(omp)});
const [exe] = resolveWorkerSpawnCmd("__omp_worker_probe", { sameBuild: true }).cmd;
process.stdout.write(Bun.spawnSync([exe, "-e", "console.log('running build')"]).stdout);`;
			const result = Bun.spawnSync([omp, "-e", probe], { env: { ...Bun.env, PI_COMPILED: "1" } });
			expect(result.stdout.toString().trim().split("\n")).toEqual(["intact:true", "running build"]);
		},
		30_000,
	);

	it.skipIf(process.platform === "win32")(
		"restarts through the upgraded launcher when the old keg is still installed",
		() => {
			stubLaunch("omp", [running, launcher], { omp: launcher });
			expect(resolveRestartCmd()).toEqual([launcher]);
			expect(resolveCliEntryCmd()).toEqual([running]);
			expect(resolveWorkerSpawnCmd("__omp_worker_test")).toEqual({ cmd: [running, "__omp_worker_test"] });
		},
	);

	it("restarts a build started by path as itself, not as another omp on PATH", () => {
		stubLaunch(running, [running, launcher], { omp: launcher });
		expect(resolveRestartCmd()).toEqual([running]);
	});

	it.skipIf(process.platform === "win32")(
		"restarts through the stable launcher, not the versioned build it resolves to",
		() => {
			using dir = utils.TempDir.createSync("omp-versioned-launcher-");
			const build = path.join(dir.path(), "installs", "19.4.2", "omp");
			const latest = path.join(dir.path(), "installs", "latest");
			fs.mkdirSync(path.dirname(build), { recursive: true });
			fs.writeFileSync(build, "", { mode: 0o755 });
			fs.symlinkSync("19.4.2", latest);
			const onPath = path.join(latest, "omp");
			setProcessProp("execPath", build);
			setProcessProp("argv0", "omp");
			vi.spyOn(utils, "isCompiledBinary").mockReturnValue(true);
			vi.spyOn(utils, "$which").mockImplementation(name => (name === "omp" ? onPath : null));
			expect(resolveRestartCmd()).toEqual([onPath]);
		},
	);

	// cmd.exe runs `omp` from the current directory before PATH and passes argv0 as typed, so on
	// Windows a bare argv0 cannot say which copy is running.
	it.skipIf(process.platform !== "win32")("restarts a bare-named Windows launch as itself", () => {
		stubLaunch("omp", [running, launcher], { omp: launcher });
		expect(resolveRestartCmd()).toEqual([running]);
	});

	describe("OMP_RESTART_LAUNCHER override", () => {
		it("uses an absolute executable path for restarts without affecting CLI entry or workers", () => {
			using dir = utils.TempDir.createSync("omp-restart-launcher-");
			const wrapper = path.join(dir.path(), "omp-dev");
			fs.writeFileSync(wrapper, "#!/bin/sh\n", { mode: 0o755 });
			vi.spyOn(utils, "isCompiledBinary").mockReturnValue(false);
			process.env.OMP_RESTART_LAUNCHER = wrapper;

			expect(resolveRestartCmd()).toEqual([wrapper]);
			expect(resolveCliEntryCmd()).not.toEqual([wrapper]);
			expect(resolveWorkerSpawnCmd("__omp_worker_test").cmd[0]).not.toBe(wrapper);
		});

		it("ignores a relative path and falls back to the normal restart command", () => {
			vi.spyOn(utils, "isCompiledBinary").mockReturnValue(false);
			process.env.OMP_RESTART_LAUNCHER = "./bin/omp-dev";

			expect(resolveRestartCmd()).toEqual(resolveCliEntryCmd());
		});

		it.skipIf(process.platform === "win32")(
			"ignores a non-executable path and falls back to the normal restart command",
			() => {
				using dir = utils.TempDir.createSync("omp-restart-launcher-nonexec-");
				const nonExec = path.join(dir.path(), "omp-dev");
				fs.writeFileSync(nonExec, "#!/bin/sh\n", { mode: 0o644 });
				vi.spyOn(utils, "isCompiledBinary").mockReturnValue(false);
				process.env.OMP_RESTART_LAUNCHER = nonExec;

				expect(resolveRestartCmd()).toEqual(resolveCliEntryCmd());
			},
		);

		it("keeps default restart resolution when unset", () => {
			vi.spyOn(utils, "isCompiledBinary").mockReturnValue(false);
			delete process.env.OMP_RESTART_LAUNCHER;

			expect(resolveRestartCmd()).toEqual(resolveCliEntryCmd());
		});
	});
});
