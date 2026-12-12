import { describe, it, expect } from "vitest";

import { runPipeline, type RunDeps } from "./run.js";
import { ExitCode } from "./exit-codes.js";
import { resolveRunConfig } from "../config/resolve-run-config.js";
import type { RunConfig, PartialRunConfig } from "../config/run-config.js";
import type { RepoHistory } from "../retrieve/retrieve.port.js";
import type { NarrateOutcome } from "../narrate/narrate.port.js";
import type { PreflightResult } from "../narrate/preflight.js";
import { parseReport } from "../assemble/report.js";
import { RetrieveError, NarrationError } from "../shared/errors.js";
import type { Ui } from "../shared/ui.js";
import { DEGRADED_BANNER, METRICS_ONLY_NOTE } from "../render/terminal/terminal-renderer.js";

const EMPTY_HISTORY: RepoHistory = { repoTarget: "/repo", commits: [] };

const NARRATIVE = {
  summary: { headline: "Healthy and steady.", overview: "An overview.", keyFindings: ["A finding"] },
  explanation: { paragraphs: ["A plain-language interpretation."] },
  coaching: { introduction: "A short plan.", chapters: [{ theme: "Cadence", steps: ["Commit smaller"] }], closingSummary: "Start with cadence." },
};

function makeConfig(flags: PartialRunConfig): RunConfig {
  return resolveRunConfig({
    cwd: "/repo",
    env: {},
    stdinIsTTY: false,
    stdoutIsTTY: false,
    nonInteractive: true,
    analysisTimestamp: "2026-01-01T00:00:00.000Z",
    flags,
  });
}

function recorder() {
  const stdout: string[] = [];
  const warnings: string[] = [];
  const errors: string[] = [];
  const infos: string[] = [];
  const ui: Ui = {
    error: (m) => errors.push(m),
    warn: (m) => warnings.push(m),
    info: (m) => infos.push(m),
    plain: () => {},
  };
  return { stdout, warnings, errors, infos, ui, writeStdout: (s: string) => stdout.push(s) };
}

/** A recorder that also captures injected file writes (Story 4.4). */
function writeRecorder() {
  const base = recorder();
  const files: { path: string; content: string }[] = [];
  const writeFile = async (path: string, content: string): Promise<void> => {
    files.push({ path, content });
  };
  return { ...base, files, writeFile };
}

const reachable = async (): Promise<PreflightResult> => ({ reachable: true });
const unreachable = (reason: string) => async (): Promise<PreflightResult> => ({ reachable: false, reason });

describe("runPipeline — terminal outcomes", () => {
  it("narrated (auto, provider reachable) → exit 0, showpiece on stdout", async () => {
    const r = recorder();
    const deps: RunDeps = {
      retrieve: async () => EMPTY_HISTORY,
      preflight: reachable,
      narrate: async (): Promise<NarrateOutcome> => ({ kind: "narrated", narrative: NARRATIVE }),
      ui: r.ui,
      writeStdout: r.writeStdout,
    };
    const code = await runPipeline(makeConfig({ aiMode: "auto", provider: "gemini", llmModel: "m" }), deps);
    expect(code).toBe(ExitCode.Success);
    expect(r.stdout.join("")).toContain("Healthy and steady.");
    expect(r.stdout.join("")).not.toContain(DEGRADED_BANNER);
  });

  it("skipped (off) → exit 0, neutral metrics-only substrate; preflight + narrate never called", async () => {
    const r = recorder();
    let preflightCalls = 0;
    let narrateCalls = 0;
    const code = await runPipeline(makeConfig({ aiMode: "off" }), {
      retrieve: async () => EMPTY_HISTORY,
      preflight: async () => {
        preflightCalls += 1;
        return { reachable: true };
      },
      narrate: async () => {
        narrateCalls += 1;
        return { kind: "skipped" };
      },
      ui: r.ui,
      writeStdout: r.writeStdout,
    });
    expect(code).toBe(ExitCode.Success);
    expect(r.stdout.join("")).toContain(METRICS_ONLY_NOTE);
    expect(preflightCalls).toBe(0);
    expect(narrateCalls).toBe(0);
  });

  it("a DEFAULTED headless-off run nudges toward the narrative (info, stderr only) — Story 6.4", async () => {
    const r = recorder();
    // No aiMode flag/env ⇒ the resolver DEFAULTS aiMode to off (headless) with provenance "default".
    const code = await runPipeline(makeConfig({}), {
      retrieve: async () => EMPTY_HISTORY,
      ui: r.ui,
      writeStdout: r.writeStdout,
    });
    expect(code).toBe(ExitCode.Success);
    const nudge = r.infos.find((m) => m.includes("metrics-only"));
    expect(nudge).toBeDefined();
    expect(nudge).toContain("AI narrative");
    expect(r.stdout.join("")).not.toContain("metrics-only — for the AI narrative"); // never on stdout
  });

  it("an EXPLICIT --no-ai run (provenance flag) emits NO nudge — Story 6.4", async () => {
    const r = recorder();
    await runPipeline(makeConfig({ aiMode: "off" }), {
      retrieve: async () => EMPTY_HISTORY,
      ui: r.ui,
      writeStdout: r.writeStdout,
    });
    expect(r.infos.some((m) => m.includes("metrics-only — for the AI narrative"))).toBe(false);
  });

  it("fail-open (auto, provider unreachable) → exit 9, ⚠ substrate, up-front warning, doomed narrate skipped", async () => {
    const r = recorder();
    let narrateCalls = 0;
    const code = await runPipeline(makeConfig({ aiMode: "auto", provider: "gemini", llmModel: "m" }), {
      retrieve: async () => EMPTY_HISTORY,
      preflight: unreachable("Ollama is not running."),
      narrate: async () => {
        narrateCalls += 1;
        return { kind: "narrated", narrative: NARRATIVE };
      },
      ui: r.ui,
      writeStdout: r.writeStdout,
    });
    expect(code).toBe(ExitCode.Degraded);
    expect(r.stdout.join("")).toContain(DEGRADED_BANNER);
    expect(r.warnings.join("")).toContain("Ollama is not running.");
    expect(narrateCalls).toBe(0); // skipped the doomed call
  });

  it("forced-AI hard fail (required, provider unreachable) → throws NarrationError (6) before retrieve", async () => {
    const r = recorder();
    let retrieveCalls = 0;
    await expect(
      runPipeline(makeConfig({ aiMode: "required", provider: "gemini", llmModel: "m" }), {
        retrieve: async () => {
          retrieveCalls += 1;
          return EMPTY_HISTORY;
        },
        preflight: unreachable("Auth failed."),
        ui: r.ui,
        writeStdout: r.writeStdout,
      }),
    ).rejects.toBeInstanceOf(NarrationError);
    expect(retrieveCalls).toBe(0);
    expect(r.stdout.join("")).toBe("");
  });
});

describe("runPipeline — stage failures propagate", () => {
  it("a retrieve failure propagates as RetrieveError (mapped to exit 4 at the shell)", async () => {
    const r = recorder();
    await expect(
      runPipeline(makeConfig({ aiMode: "off" }), {
        retrieve: async () => {
          throw new RetrieveError("not a git repo");
        },
        ui: r.ui,
        writeStdout: r.writeStdout,
      }),
    ).rejects.toBeInstanceOf(RetrieveError);
    expect(r.stdout.join("")).toBe("");
  });

  it("a retrieve failure produces NO partial output — empty stdout, no file written (Story 5.3 AC3)", async () => {
    const r = writeRecorder();
    await expect(
      runPipeline(makeConfig({ aiMode: "off", outputFormats: ["terminal", "html", "json"] }), {
        retrieve: async () => {
          throw new RetrieveError("Could not reach the remote.");
        },
        ui: r.ui,
        writeStdout: r.writeStdout,
        writeFile: r.writeFile,
      }),
    ).rejects.toBeInstanceOf(RetrieveError);
    expect(r.stdout.join("")).toBe(""); // nothing rendered to stdout
    expect(r.files).toHaveLength(0); // no artifact written — never a partial Report
  });

  it("the narrated showpiece path does not require AI keys when narrate is injected", async () => {
    const r = recorder();
    const code = await runPipeline(makeConfig({ aiMode: "auto", provider: "gemini", llmModel: "m" }), {
      retrieve: async () => EMPTY_HISTORY,
      preflight: reachable,
      narrate: async () => ({ kind: "narrated", narrative: NARRATIVE }),
      ui: r.ui,
      writeStdout: r.writeStdout,
    });
    expect(code).toBe(ExitCode.Success);
  });
});

describe("runPipeline — commit selection (Story 2.6)", () => {
  const FIVE: RepoHistory = {
    repoTarget: "/repo",
    commits: ["2024-01-01", "2024-01-05", "2024-03-01", "2024-03-10", "2024-03-20"].map((day, i) => ({
      sha: `c${i + 1}`,
      author: { name: i % 2 === 0 ? "Alice" : "Bob", email: i % 2 === 0 ? "alice@x.com" : "bob@x.com" },
      committer: { name: "Alice", email: "alice@x.com" },
      authoredAt: `${day}T10:00:00.000Z`,
      committedAt: `${day}T10:00:00.000Z`,
      message: `commit ${i + 1}`,
      parents: i === 2 ? ["c2", "x"] : ["p"], // c3 is a merge
      files: [{ path: "a.ts", additions: 1, deletions: 0 }],
    })),
  };

  /** Run the pipeline and capture the `analysis` the narrate stage receives. */
  async function analysisFor(flags: PartialRunConfig) {
    const r = recorder();
    let commitCount: number | undefined;
    await runPipeline(makeConfig({ aiMode: "auto", provider: "gemini", llmModel: "m", ...flags }), {
      retrieve: async () => FIVE,
      preflight: reachable,
      narrate: async (analysis) => {
        const dist = analysis.metrics.find((m) => m.id === "a-commit-size-distribution");
        commitCount = (dist?.value as { commitCount?: number } | undefined)?.commitCount;
        return { kind: "narrated", narrative: NARRATIVE };
      },
      ui: r.ui,
      writeStdout: r.writeStdout,
    });
    return commitCount;
  }

  it("applies max-commits before analyze — the analysis reflects the narrowed slice", async () => {
    expect(await analysisFor({})).toBe(5); // no selection → all five
    expect(await analysisFor({ maxCommits: 2 })).toBe(2); // narrowed to the most-recent two
  });

  it("applies no-merges before analyze — the merge commit is excluded from the metrics", async () => {
    expect(await analysisFor({ noMerges: true })).toBe(4); // c3 (merge) dropped → four
  });
});

describe("runPipeline — large commit histories", () => {
  const history: RepoHistory = {
    repoTarget: "/repo",
    commits: Array.from({ length: 120 }, (_, i) => ({
      sha: `c${i + 1}`,
      author: { name: "Alice", email: "alice@x.com" },
      committer: { name: "Alice", email: "alice@x.com" },
      authoredAt: "2024-01-01T10:00:00.000Z",
      committedAt: "2024-01-01T10:00:00.000Z",
      message: `commit ${i + 1}`,
      parents: ["p"],
      files: [{ path: "a.ts", additions: 1, deletions: 0 }],
    })),
  };

  it.each([
    { maxCommits: undefined, analyzedCommits: 120 },
    { maxCommits: 110, analyzedCommits: 110 },
  ])("analyzes $analyzedCommits of 120 commits with maxCommits=$maxCommits", async ({ maxCommits, analyzedCommits }) => {
    const r = recorder();
    const code = await runPipeline(makeConfig({ aiMode: "off", maxCommits, outputFormats: ["json"], outputPath: "-" }), {
      retrieve: async () => history,
      ui: r.ui,
      writeStdout: r.writeStdout,
    });
    expect(code).toBe(ExitCode.Success);
    const report = parseReport(r.stdout.join(""));
    expect(report.provenance?.scale).toMatchObject({ totalCommits: 120, analyzedCommits });
    expect(report.provenance?.entitlement).toBeUndefined();
    expect(r.infos.join("\n")).not.toContain("Free tier cap");
  });
});

describe("runPipeline — multi-format output dispatch (Story 4.4)", () => {
  const narrate = async (): Promise<NarrateOutcome> => ({ kind: "narrated", narrative: NARRATIVE });

  it("the default (terminal) selection still renders to stdout — back-compat", async () => {
    const r = writeRecorder();
    const code = await runPipeline(makeConfig({ aiMode: "off" }), {
      retrieve: async () => EMPTY_HISTORY,
      ui: r.ui,
      writeStdout: r.writeStdout,
      writeFile: r.writeFile,
    });
    expect(code).toBe(ExitCode.Success);
    expect(r.stdout.join("")).toContain(METRICS_ONLY_NOTE);
    expect(r.files).toHaveLength(0); // nothing written to disk
  });

  it("--format json -o - writes the canonical Report JSON to STDOUT (machine-clean)", async () => {
    const r = writeRecorder();
    await runPipeline(makeConfig({ aiMode: "auto", provider: "gemini", llmModel: "m", outputFormats: ["json"], outputPath: "-" }), {
      retrieve: async () => EMPTY_HISTORY,
      preflight: reachable,
      narrate,
      ui: r.ui,
      writeStdout: r.writeStdout,
      writeFile: r.writeFile,
    });
    expect(r.files).toHaveLength(0); // '-' → stdout, not a file
    const out = r.stdout.join("");
    const parsed = parseReport(out); // it is the canonical, parseable Report JSON
    expect(parsed.narrative?.summary.headline).toBe("Healthy and steady.");
  });

  it("--format json (no path) writes the file and keeps stdout empty + a stderr 'Wrote' line", async () => {
    const r = writeRecorder();
    await runPipeline(makeConfig({ aiMode: "off", outputFormats: ["json"] }), {
      retrieve: async () => EMPTY_HISTORY,
      ui: r.ui,
      writeStdout: r.writeStdout,
      writeFile: r.writeFile,
    });
    expect(r.stdout.join("")).toBe(""); // machine-clean: nothing on stdout
    expect(r.files).toHaveLength(1);
    expect(r.files[0].path).toBe("commit-whisper-report.json");
    expect(parseReport(r.files[0].content).analysis).toBeDefined();
    expect(r.infos.join("\n")).toContain("Wrote json → commit-whisper-report.json");
  });

  it("--format terminal,html writes terminal to stdout AND the html file", async () => {
    const r = writeRecorder();
    await runPipeline(makeConfig({ aiMode: "off", outputFormats: ["terminal", "html"] }), {
      retrieve: async () => EMPTY_HISTORY,
      ui: r.ui,
      writeStdout: r.writeStdout,
      writeFile: r.writeFile,
    });
    expect(r.stdout.join("")).toContain(METRICS_ONLY_NOTE); // terminal on stdout
    expect(r.files).toHaveLength(1);
    expect(r.files[0].path).toBe("commit-whisper-report.html");
    expect(r.files[0].content).toContain("<!doctype html>");
  });

  it("renders all selected formats from ONE report — narrate is called at most once", async () => {
    const r = writeRecorder();
    let narrateCalls = 0;
    await runPipeline(makeConfig({ aiMode: "auto", provider: "gemini", llmModel: "m", outputFormats: ["terminal", "html", "markdown", "json"] }), {
      retrieve: async () => EMPTY_HISTORY,
      preflight: reachable,
      narrate: async () => {
        narrateCalls += 1;
        return { kind: "narrated", narrative: NARRATIVE };
      },
      ui: r.ui,
      writeStdout: r.writeStdout,
      writeFile: r.writeFile,
    });
    expect(narrateCalls).toBe(1); // one narration feeds every format
    expect(r.files.map((f) => f.path)).toEqual(["commit-whisper-report.html", "commit-whisper-report.md", "commit-whisper-report.json"]);
  });

  it("a writeFile failure surfaces as RenderError (exit 7) naming the path", async () => {
    const r = writeRecorder();
    await expect(
      runPipeline(makeConfig({ aiMode: "off", outputFormats: ["json"] }), {
        retrieve: async () => EMPTY_HISTORY,
        ui: r.ui,
        writeStdout: r.writeStdout,
        writeFile: async () => {
          throw new Error("EACCES: permission denied");
        },
      }),
    ).rejects.toMatchObject({ exitCode: ExitCode.Render });
  });
});

/** A recorder that also captures injected file writes + browser opens. */
function openRecorder() {
  const base = writeRecorder();
  const opened: string[] = [];
  const openBrowser = async (target: string): Promise<void> => {
    opened.push(target);
  };
  return { ...base, opened, openBrowser };
}

describe("runPipeline — HTML auto-open (Story 4.5)", () => {
  it("autoOpen + an HTML file → opens it once + a stderr 'Opened' line", async () => {
    const r = openRecorder();
    const code = await runPipeline(makeConfig({ aiMode: "off", outputFormats: ["html"] }), {
      retrieve: async () => EMPTY_HISTORY,
      ui: r.ui,
      writeStdout: r.writeStdout,
      writeFile: r.writeFile,
      openBrowser: r.openBrowser,
      autoOpen: true,
    });
    expect(code).toBe(ExitCode.Success);
    expect(r.opened).toEqual(["commit-whisper-report.html"]);
    expect(r.infos.join("\n")).toContain("Opened commit-whisper-report.html in your browser");
  });

  it("autoOpen defaults off — html is written but never opened", async () => {
    const r = openRecorder();
    await runPipeline(makeConfig({ aiMode: "off", outputFormats: ["html"] }), {
      retrieve: async () => EMPTY_HISTORY,
      ui: r.ui,
      writeStdout: r.writeStdout,
      writeFile: r.writeFile,
      openBrowser: r.openBrowser,
      // autoOpen omitted → false
    });
    expect(r.files).toHaveLength(1); // file written
    expect(r.opened).toHaveLength(0); // but not opened
  });

  it("autoOpen but HTML went to stdout ('-') → nothing to open", async () => {
    const r = openRecorder();
    await runPipeline(makeConfig({ aiMode: "off", outputFormats: ["html"], outputPath: "-" }), {
      retrieve: async () => EMPTY_HISTORY,
      ui: r.ui,
      writeStdout: r.writeStdout,
      writeFile: r.writeFile,
      openBrowser: r.openBrowser,
      autoOpen: true,
    });
    expect(r.opened).toHaveLength(0); // stdout has no file path to open
    expect(r.files).toHaveLength(0);
  });

  it("autoOpen but no HTML selected (json only) → opener not called", async () => {
    const r = openRecorder();
    await runPipeline(makeConfig({ aiMode: "off", outputFormats: ["json"] }), {
      retrieve: async () => EMPTY_HISTORY,
      ui: r.ui,
      writeStdout: r.writeStdout,
      writeFile: r.writeFile,
      openBrowser: r.openBrowser,
      autoOpen: true,
    });
    expect(r.opened).toHaveLength(0);
  });

  it("an open failure is NON-FATAL — the run still exits normally + a stderr 'Could not open' line", async () => {
    const r = writeRecorder();
    const code = await runPipeline(makeConfig({ aiMode: "off", outputFormats: ["html"] }), {
      retrieve: async () => EMPTY_HISTORY,
      ui: r.ui,
      writeStdout: r.writeStdout,
      writeFile: r.writeFile,
      openBrowser: async () => {
        throw new Error("no DISPLAY");
      },
      autoOpen: true,
    });
    expect(code).toBe(ExitCode.Success); // browser failure never fails the run
    expect(r.files).toHaveLength(1); // the artifact is on disk
    expect(r.warnings.join("\n")).toContain("Could not open a browser automatically — open commit-whisper-report.html manually");
  });

  it("a later write failure preserves earlier output but skips subsequent targets and auto-open", async () => {
    const r = openRecorder();
    await expect(
      runPipeline(makeConfig({ aiMode: "off", outputFormats: ["html", "json", "terminal", "markdown"] }), {
        retrieve: async () => EMPTY_HISTORY,
        ui: r.ui,
        writeStdout: r.writeStdout,
        writeFile: async (path, content) => {
          if (path === "commit-whisper-report.json") {
            throw new Error("EACCES");
          }
          await r.writeFile(path, content);
        },
        openBrowser: r.openBrowser,
        autoOpen: true,
      }),
    ).rejects.toMatchObject({
      exitCode: ExitCode.Render,
      message: "Failed to write the json report to commit-whisper-report.json: EACCES",
    });
    expect(r.files.map(({ path }) => path)).toEqual(["commit-whisper-report.html"]);
    expect(r.stdout).toHaveLength(0);
    expect(r.opened).toHaveLength(0);
  });
});

/** A `Progress` recorder capturing the ordered stage timeline the pipeline drives. */
function progressRecorder() {
  const events: string[] = [];
  const progress = {
    start: (label: string) => events.push(`start:${label}`),
    update: (label: string) => events.push(`update:${label}`),
    done: (label?: string) => events.push(`done:${label ?? ""}`),
    fail: (label?: string) => events.push(`fail:${label ?? ""}`),
    clear: () => events.push("clear"),
  };
  return { events, progress };
}

describe("runPipeline — live stage progress", () => {
  it("drives retrieve → metrics → narrate → render, each opened and closed (✓) in order", async () => {
    const r = recorder();
    const p = progressRecorder();
    const code = await runPipeline(makeConfig({ aiMode: "auto", provider: "gemini", llmModel: "m" }), {
      retrieve: async () => EMPTY_HISTORY,
      preflight: reachable,
      narrate: async (): Promise<NarrateOutcome> => ({ kind: "narrated", narrative: NARRATIVE }),
      ui: r.ui,
      writeStdout: r.writeStdout,
      progress: p.progress,
    });
    expect(code).toBe(ExitCode.Success);
    const starts = p.events.filter((e) => e.startsWith("start:"));
    expect(starts).toEqual([
      "start:Retrieving commit history…",
      "start:Computing metrics…",
      "start:Generating AI narrative…",
      "start:Rendering report…",
    ]);
    // Every started stage is closed with a ✓ (done) — no dangling spinner, no fail.
    expect(p.events.filter((e) => e.startsWith("done:"))).toHaveLength(4);
    expect(p.events.some((e) => e.startsWith("fail:"))).toBe(false);
  });

  it("metrics-only (off) shows NO narrative stage chrome", async () => {
    const r = recorder();
    const p = progressRecorder();
    await runPipeline(makeConfig({ aiMode: "off" }), {
      retrieve: async () => EMPTY_HISTORY,
      ui: r.ui,
      writeStdout: r.writeStdout,
      progress: p.progress,
    });
    expect(p.events.some((e) => e.includes("AI narrative"))).toBe(false);
    expect(p.events.filter((e) => e.startsWith("start:"))).toEqual([
      "start:Retrieving commit history…",
      "start:Computing metrics…",
      "start:Rendering report…",
    ]);
  });

  it("a retrieve failure marks the stage failed (✗) before the typed error propagates", async () => {
    const r = recorder();
    const p = progressRecorder();
    await expect(
      runPipeline(makeConfig({ aiMode: "off" }), {
        retrieve: async () => {
          throw new RetrieveError("clone failed");
        },
        ui: r.ui,
        writeStdout: r.writeStdout,
        progress: p.progress,
      }),
    ).rejects.toMatchObject({ exitCode: ExitCode.Retrieve });
    expect(p.events).toContain("start:Retrieving commit history…");
    expect(p.events.some((e) => e.startsWith("fail:"))).toBe(true);
    expect(p.events.some((e) => e.startsWith("done:"))).toBe(false);
  });

  it("an unreachable provider in auto closes narrate as 'unavailable' (fail-open, not ✗)", async () => {
    const r = recorder();
    const p = progressRecorder();
    const code = await runPipeline(makeConfig({ aiMode: "auto", provider: "gemini", llmModel: "m" }), {
      retrieve: async () => EMPTY_HISTORY,
      preflight: unreachable("offline"),
      ui: r.ui,
      writeStdout: r.writeStdout,
      progress: p.progress,
    });
    expect(code).toBe(ExitCode.Degraded);
    expect(p.events).toContain("done:Narrative unavailable — metrics-only");
    expect(p.events.some((e) => e.startsWith("fail:"))).toBe(false);
  });
});



