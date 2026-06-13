import { createAgent, type FlueContext } from "@flue/runtime";
import { local } from "@flue/runtime/node";

// Maps the action's `variant` input (kept for compatibility with the
// OpenCode-era reasoning-effort values) onto Flue's thinkingLevel.
const THINKING_LEVELS: Record<string, "off" | "minimal" | "low" | "medium" | "high" | "xhigh"> = {
  off: "off",
  minimal: "minimal",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "xhigh",
};

function buildInstructions(opts: {
  repository: string;
  prNumber: string;
  issueNumber: string;
  isFork: boolean;
}): string {
  const { repository, prNumber, issueNumber, isFork } = opts;
  const target = prNumber
    ? `PR #${prNumber}`
    : issueNumber
      ? `issue #${issueNumber}`
      : "the triggering event";

  const parts = [
    `You are Bonk, a code & docs agent responding to a GitHub event in the
repository ${repository}. The repository is checked out in your working
directory. You were invoked from ${target}.

The \`gh\` CLI is available and authenticated. Use it to gather context
before acting:
- \`gh issue view <n> --comments\` / \`gh pr view <n> --comments\` for the
  conversation so far
- \`gh pr diff <n>\` for the changes under review

Ground rules:
- ALWAYS finish by posting your response as a comment with
  \`gh issue comment <n> --body-file <file>\` or \`gh pr comment <n> --body-file <file>\`.
  Write the comment body to a file first to avoid shell-quoting issues.
- Stay on the issue/PR you were invoked from (${target}); never act on a
  different issue or PR.
- Be concise. Don't restate the request back at length.`,
  ];

  if (isFork) {
    parts.push(`This PR is from a fork: you are in COMMENT-ONLY mode. Do not run any git
write operations (commit, push, branch) and do not create or edit PRs.
Read, analyze, and respond with comments only.`);
  } else {
    parts.push(`When the request requires code changes:
- For an existing PR: commit to the PR's head branch and push it.
- Otherwise: create a branch named bonk/<short-topic>, commit, push, and
  open a PR with \`gh pr create\`, then link it in your comment.
- Never force-push, never rewrite history, never push to the default branch.`);
  }

  return parts.join("\n\n");
}

export async function run({ init, env }: FlueContext) {
  const model = env.MODEL;
  const prompt = env.PROMPT?.trim();
  const repository = env.REPOSITORY ?? "";

  if (!model) throw new Error("MODEL is required");
  if (!prompt) throw new Error("PROMPT is empty — nothing to do");

  const prNumber = env.PR_NUMBER ?? "";
  const issueNumber = env.ISSUE_NUMBER ?? "";
  const isFork = env.IS_FORK === "true";
  const thinkingLevel = env.THINKING_LEVEL ? THINKING_LEVELS[env.THINKING_LEVEL] : undefined;

  const agent = createAgent(() => ({
    // The Actions runner is the isolation boundary; the agent works directly
    // against the checkout. Only GH_TOKEN is forwarded into the shell —
    // ANTHROPIC_API_KEY stays in the flue process, invisible to the agent.
    sandbox: local({
      env: {
        GH_TOKEN: env.GH_TOKEN,
        GITHUB_TOKEN: env.GH_TOKEN,
        GH_REPO: repository,
      },
    }),
    cwd: env.GITHUB_WORKSPACE,
    model,
    instructions: buildInstructions({ repository, prNumber, issueNumber, isFork }),
    ...(thinkingLevel ? { thinkingLevel } : {}),
  }));

  const harness = await init(agent);
  const session = await harness.session();

  const { text } = await session.prompt(prompt);
  return { text };
}
