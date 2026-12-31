import chalk from 'chalk';
import { header, section, ok, warn, info, error, arrow } from '../ui.js';
import { openUrl } from '../utils/open.js';
import {
  beginClaudeOAuthLogin,
  clearClaudeOAuthCredential,
  getClaudeOAuthStatus,
  hasClaudeOAuthCredential,
  readClaudeOAuthCredential,
  type ClaudeOAuthCredential,
  type ClaudeOAuthLoginSession,
} from '../../claude-oauth.js';

/** Release stdin so a piped/closed input can't keep the CLI process alive. */
function releaseStdin(): void {
  try { (process.stdin as any).pause?.(); } catch { /* ignore */ }
  try { (process.stdin as any).unref?.(); } catch { /* ignore */ }
}

/** Read a single line; rejects on EOF instead of hanging forever. */
async function askLine(question: string): Promise<string> {
  const { createInterface } = await import('readline');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (fn: () => void) => {
      if (done) return;
      done = true;
      try { rl.close(); } catch { /* ignore */ }
      releaseStdin();
      fn();
    };
    rl.question(question, (answer) => finish(() => resolve(answer.trim())));
    rl.once('close', () => finish(() => reject(new Error('No input received'))));
  });
}

interface LoginOptions {
  headless?: boolean;
  noBrowser?: boolean;
  force?: boolean;
}

function isClaudeProviderArg(provider?: string): boolean {
  if (!provider) return true;
  const p = provider.trim().toLowerCase();
  return p === 'claude' || p === 'claude-oauth' || p === 'anthropic' || p === 'claude-code';
}

function formatExpiry(expiresAt: number | null): string {
  if (!expiresAt) return 'unknown';
  try { return new Date(expiresAt).toLocaleString(); } catch { return String(expiresAt); }
}

async function notifyProxyReload(): Promise<void> {
  const port = process.env.API_PORT || '4000';
  try {
    const res = await fetch(`http://localhost:${port}/api/reload`, {
      method: 'POST',
      signal: AbortSignal.timeout(2500),
    });
    if (res.ok) {
      console.log(`  ${ok('Proxy configuration hot-reloaded')}`);
      return;
    }
  } catch { /* proxy not running or auth-protected */ }
  console.log(`  ${info('Restart the running proxy (`antigravity stop && antigravity start`) to pick up the new provider.')}`);
}

/**
 * Race the browser callback against a pasted code/URL. If the callback arrives
 * first the readline prompt is closed; if the user pastes something first the
 * pending callback server is cancelled.
 */
async function waitWithManualInput(session: ClaudeOAuthLoginSession): Promise<ClaudeOAuthCredential> {
  if (!process.stdin.isTTY) {
    return session.wait();
  }
  const { createInterface } = await import('readline');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  let closed = false;
  const closeRl = () => {
    if (closed) return;
    closed = true;
    try { rl.close(); } catch { /* ignore */ }
    releaseStdin();
  };
  let asked = false;
  const manual = new Promise<string>((resolve) => {
    const ask = () => {
      if (closed) return;
      asked = true;
      rl.question(`  ${chalk.cyan('?')} Paste the code / redirect URL here if the browser cannot reach localhost: `, (answer) => {
        resolve(answer.trim());
      });
      rl.once('close', () => resolve(''));
    };
    // Only prompt when there is a TTY; keep output tidy.
    ask();
  });
  try {
    return await Promise.race([
      session.wait().then((cred) => { closeRl(); return cred; }),
      manual.then(async (input) => {
        if (!input || !asked) return session.wait();
        const cred = await session.submitCode(input);
        closeRl();
        return cred;
      }),
    ]);
  } finally {
    closeRl();
  }
}

export async function loginCommand(provider?: string, opts?: LoginOptions): Promise<void> {
  if (!isClaudeProviderArg(provider)) {
    error(`Unsupported provider "${provider}" for login.`, 'Only Claude OAuth is supported: antigravity login [claude]');
    process.exitCode = 1;
    return;
  }

  header('Claude OAuth Login', 'Sign in with your Claude Pro/Max subscription (Claude Code OAuth)');
  console.log(`  ${chalk.dim('Uses the same PKCE OAuth flow as Claude Code / the pi harness.')}`);
  console.log(`  ${chalk.dim('This is separate from your Claude Code login and uses its own token file.')}\n`);

  const existing = getClaudeOAuthStatus();
  if (existing.signedIn && !existing.expired && !opts?.force) {
    console.log(`  ${ok('Already signed in to Claude OAuth')}`);
    console.log(`  ${chalk.dim('Token expires:')} ${formatExpiry(existing.expiresAt)}${existing.subscriptionType ? chalk.dim(` · ${existing.subscriptionType}`) : ''}`);
    console.log(`  ${chalk.dim('Use --force to sign in again.')}\n`);
    return;
  }
  if (existing.signedIn && existing.expired) {
    console.log(`  ${warn('Existing Claude OAuth token is expired — starting a new sign-in.')}\n`);
  }

  // Without an interactive terminal the browser callback can't be used; fall
  // back to the copy-code flow so the command never hangs waiting for a paste.
  const mode = opts?.headless || !process.stdin.isTTY ? 'copy_code' : 'browser';
  const session = await beginClaudeOAuthLogin({ mode });
  let cred: ClaudeOAuthCredential;
  try {
    section(mode === 'copy_code' ? 'Sign in (copy code)' : 'Sign in with browser');
    console.log(`  ${chalk.dim('Open this URL in your browser:')}`);
    console.log(`  ${chalk.cyan(session.url)}\n`);
    if (!opts?.noBrowser) {
      try { openUrl(session.url); } catch { /* ignore */ }
      console.log(`  ${arrow('Opened your browser')}`);
    }

    if (mode === 'copy_code') {
      const input = await askLine('  ? Paste the code Anthropic shows after you sign in: ');
      if (!input) throw new Error('No code pasted');
      cred = await session.submitCode(input);
    } else {
      cred = await waitWithManualInput(session);
    }
  } catch (err: any) {
    error(err?.message || String(err));
    process.exitCode = 1;
    return;
  } finally {
    session.close();
  }

  const saved = readClaudeOAuthCredential();
  section('Signed in');
  console.log(`  ${ok('Claude OAuth credentials saved')}`);
  console.log(`  ${chalk.dim('Token expires:')} ${formatExpiry(cred.expires)}${saved?.subscriptionType ? chalk.dim(` · ${saved.subscriptionType}`) : ''}`);
  console.log(`  ${chalk.dim('File:')} ${chalk.cyan('~/.antigravity/claude-oauth.json')}\n`);
  console.log(`  ${arrow('Models mapped to provider "claude-oauth" in models.json will now use your Claude subscription.')}`);
  console.log(`  ${arrow('Add "claude-oauth" to PROVIDER_PRIORITY to make it part of the global failover chain.')}\n`);
  await notifyProxyReload();
}

export async function logoutCommand(provider?: string): Promise<void> {
  if (!isClaudeProviderArg(provider)) {
    error(`Unsupported provider "${provider}" for logout.`, 'Only Claude OAuth is supported: antigravity logout [claude]');
    process.exitCode = 1;
    return;
  }
  header('Claude OAuth Logout');
  if (!hasClaudeOAuthCredential()) {
    console.log(`  ${info('No Claude OAuth credentials are stored.')}\n`);
    return;
  }
  const removed = clearClaudeOAuthCredential();
  console.log(`  ${removed ? ok('Removed stored Claude OAuth credentials') : warn('Could not remove Claude OAuth credentials')}`);
  console.log(`  ${chalk.dim('Your Claude Code login (~/.claude/.credentials.json) is left untouched.')}\n`);
  await notifyProxyReload();
}
