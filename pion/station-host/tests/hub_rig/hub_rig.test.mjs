// Node test wrapper for `pion/station-host/tests/hub_rig` (real `actor.pion::run` + virtual clock + scripted turns).
// Compiles the `hub_rig` Pion binary once and runs each suite individually against the real `host_sessions::run` loop.
import { execFileSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../../..");
const pkgDir = here;
const binPath = join(tmpdir(), `hub-rig-test-${process.pid}`);

function resolvePionc() {
  if (process.env.PIONC && existsSync(process.env.PIONC)) return process.env.PIONC;
  return "pionc";
}

before(() => {
  execFileSync(resolvePionc(), ["build", pkgDir, "-o", binPath], {
    cwd: repoRoot,
    stdio: "inherit",
  });
});

after(() => {
  rmSync(binPath, { force: true });
});

function runSuite(name) {
  execFileSync(binPath, ["--filter", name], { cwd: repoRoot, stdio: "inherit" });
}

test("hub-rig(smoke): real actor.pion::run loop, MCP chat_post + chat_state, virtual clock 60s waitOver", () => runSuite("smoke"));
test("hub-rig(notice-code-e2e): live failed model turn persists station.notice.modelWhy in entries.notice", () => runSuite("notice-code-e2e"));
test("hub-rig(long-chat): mid-turn compaction steer, unsteerable one-shot prompt, short chat skip, cleared long chat", () => runSuite("long-chat"));
test("hub-rig(actor-afresh-source): live account-switch failover across 513 runtime_sessions rows clears resume and switches profile", () => runSuite("actor-afresh-source"));
test("hub-rig(background-work-read): restart recovery dispatches rate_limit refill and restores 600s waiting timer", () => runSuite("background-work-read"));
test("hub-rig(many-threads-bounded): 10x extra joined threads keeps cleared prompt and tool execution bounded", () => runSuite("many-threads-bounded"));
test("hub-rig(pending-existence): failed_input suppresses tight retry loop while sibling sessions and WorkspaceBack proceed", () => runSuite("pending-existence"));
test("hub-rig(lifecycle-waits): DeleteSession removes session row and workspace dir while preserving external transcripts", () => runSuite("lifecycle-waits"));
test("hub-rig(review-pending-card-reader): options card posted, edited in place, reflected in Entries, closed via CloseCard", () => runSuite("review-pending-card-reader"));
test("hub-rig(actor-card-state-reader): options card need_human closed by person reply and completed all_done", () => runSuite("actor-card-state-reader"));
test("hub-rig(waiting-progress): virtual clock 30s waitOver, mid-wait message cancellation, watch=true job re-arming", () => runSuite("waiting-progress"));
test("hub-rig(open-stuck): start failure does not wedge running state; Evict cancels stop token; Archive persists archived_at", () => runSuite("open-stuck"));
test("hub-rig(handover-recovery): two-generation handover.json write and crash recovery without handover.json", () => runSuite("handover-recovery"));
test("hub-rig(handover-kept-sends): sequential restarts claim handover.json cleanly and resume chat delivery", () => runSuite("handover-kept-sends"));
test("hub-rig(orphan-runners): session deleted between handover and restart is ignored while kept session resumes", () => runSuite("orphan-runners"));
test("hub-rig(agent-start-errors): launch failure posts station notice and Command::Retry recovers cleanly", () => runSuite("agent-start-errors"));
test("hub-rig(regenerate-title): mid-turn SetTitle updates title with zero steers injected into active turn", () => runSuite("regenerate-title"));
test("hub-rig(cold-shutdown): Request::Hold pauses delivery until Request::Release and shuts down cleanly", () => runSuite("cold-shutdown"));
test("hub-rig(state-question-reader): need_human question recorded on turn 1, person reply answered in turn 2 all_done", () => runSuite("state-question-reader"));
test("hub-rig(conversation-extra): multi-agent shared thread posts visible in Entries across conversation members", () => runSuite("conversation-extra"));
test("hub-rig(conversation-review-fixes): conversation anchor preserves title across SetTitle and single-member Archive", () => runSuite("conversation-review-fixes"));
test("hub-rig(default-visibility): default_hidden session still delivers inbound turns through live actor", () => runSuite("default-visibility"));
test("hub-rig(manual-archive-mention): manual Archive sets archived_auto=0 and new message reopens and delivers", () => runSuite("manual-archive-mention"));
