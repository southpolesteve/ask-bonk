import {
  createAgent,
  type FlueContext,
  type SandboxFactory,
  type WorkflowRouteHandler,
} from "@flue/runtime";
import { getSandbox } from "@cloudflare/sandbox";
import { DEFAULT_MODEL, type Env, type AskRequest, type AskResult } from "../types";
import { getInstallationId } from "../oidc";
import { getInstallationToken } from "../github";
import { createLogger } from "../log";
import { SandboxError, ValidationError } from "../errors";

const WORK_DIR = "/home/user/workspace";

const BASE_INSTRUCTIONS = `You are Bonk, a code & docs agent. You are working in a clone of a
GitHub repository at ${WORK_DIR}. Answer the user's request directly and
concisely. When asked to make changes, edit the files in place; do not
commit or push unless explicitly asked to.`;

// Bearer auth with ASK_SECRET. Runs in the worker isolate before the
// workflow is admitted into its Durable Object; an empty or missing secret
// disables the endpoint entirely.
export const route: WorkflowRouteHandler = async (c, next) => {
  const secret = (c.env as Env).ASK_SECRET;
  if (!secret) {
    return c.json({ error: "Ask endpoint is disabled" }, 403);
  }
  const header = c.req.header("Authorization");
  if (header !== `Bearer ${secret}`) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  return next();
};

// Runs a Flue agent against the repo in a Cloudflare Sandbox.
//
// Flow:
// 1. Look up the GitHub App installation and mint an installation token
// 2. Clone the repo into a per-run sandbox container
// 3. Configure git identity + credential helper
// 4. Run the agent (Flue's built-in read/write/edit/bash/grep/glob tools)
// 5. Report changed files alongside the agent's response
//
// Invoke with POST /workflows/ask?wait=result for a synchronous response,
// or take the 202 + run id and stream events from GET /runs/:runId.
export async function run({ init, id, env, payload }: FlueContext<AskRequest, Env>): Promise<AskResult> {
  const { owner, repo, prompt, model, instructions, thinkingLevel } = payload ?? ({} as AskRequest);

  if (!owner || !repo || !prompt) {
    throw new ValidationError({ message: "Missing required fields: owner, repo, prompt" });
  }

  const modelString = model ?? env.DEFAULT_MODEL ?? DEFAULT_MODEL;
  if (modelString.split("/").length < 2 || modelString.startsWith("/") || modelString.endsWith("/")) {
    throw new ValidationError({
      message: `Invalid model ${modelString}. Model must be in the format "provider/model".`,
    });
  }

  const log = createLogger({ owner, repo, ask_id: id });

  // Look up installation ID for this repo (uses cache, falls back to GitHub API)
  const installationResult = await getInstallationId(env, owner, repo);
  if (installationResult.isErr()) {
    throw new ValidationError({
      message: `No GitHub App installation found for ${owner}/${repo}`,
    });
  }

  let token: string;
  try {
    token = await getInstallationToken(env, installationResult.value.id);
  } catch (error) {
    log.errorWithException("ask_token_failed", error);
    throw new SandboxError({ operation: "getInstallationToken", cause: error });
  }

  const sandbox = getSandbox(env.Sandbox, id);
  const repoUrl = `https://x-access-token:${token}@github.com/${owner}/${repo}.git`;

  try {
    await sandbox.gitCheckout(repoUrl, { targetDir: WORK_DIR, branch: undefined });
  } catch (error) {
    log.errorWithException("ask_clone_failed", error);
    throw new SandboxError({ operation: "gitCheckout", cause: error });
  }

  // Configure git identity for any commits the agent might make
  const gitConfigResult = await sandbox.exec(
    `git config user.name "bonk[bot]" && git config user.email "bonk[bot]@users.noreply.github.com"`,
    { cwd: WORK_DIR },
  );
  if (!gitConfigResult.success) {
    log.error("ask_git_config_failed", { stderr: gitConfigResult.stderr });
  }

  // Configure credential helper for git push
  await sandbox.exec(
    `git config credential.helper '!f() { echo "username=x-access-token"; echo "password=${token}"; }; f'`,
    { cwd: WORK_DIR },
  );

  const agent = createAgent(() => ({
    // On the Cloudflare target, Flue's runtime adapts a @cloudflare/sandbox
    // instance via its resolveSandbox hook; the published SandboxFactory type
    // doesn't include that shape, hence the cast.
    sandbox: sandbox as unknown as SandboxFactory,
    cwd: WORK_DIR,
    model: modelString,
    instructions: instructions ? `${BASE_INSTRUCTIONS}\n\n${instructions}` : BASE_INSTRUCTIONS,
    ...(thinkingLevel ? { thinkingLevel } : {}),
  }));

  const harness = await init(agent);
  const session = await harness.session();

  const promptStartTime = Date.now();
  const { text } = await session.prompt(prompt);
  log.info("ask_prompt_completed", { duration_ms: Date.now() - promptStartTime });

  // Check for changes the agent made in the working tree
  const statusResult = await sandbox.exec("git status --porcelain", { cwd: WORK_DIR });
  const hasChanges = statusResult.success && statusResult.stdout.trim().length > 0;
  const changedFiles = hasChanges
    ? statusResult.stdout
        .trim()
        .split("\n")
        .map((line: string) => line.slice(3).trim())
        .filter((f: string) => f.length > 0)
    : [];

  return {
    text,
    changedFiles: changedFiles.length > 0 ? changedFiles : null,
    model: modelString,
  };
}
