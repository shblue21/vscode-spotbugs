import type { CancellationToken, Uri } from 'vscode';
import { JavaCompileWorkspaceStatus, JavaLanguageServerCommands } from '../constants/commands';
import { ensureJavaCommandsAvailable } from '../core/utils';
import { Logger } from '../core/logger';
import { requestProjectBuild, requestWorkspaceBuild } from '../lsp/javaLsGateway';

const LSP_REQUEST_CANCELLED = -32800;

export async function buildJavaAuto(
  target: 'workspace' | Uri,
  token?: CancellationToken,
): Promise<number | undefined> {
  if (token?.isCancellationRequested) return JavaCompileWorkspaceStatus.cancelled;

  const isWorkspace = target === 'workspace';
  const command = isWorkspace
    ? JavaLanguageServerCommands.COMPILE_WORKSPACE
    : JavaLanguageServerCommands.BUILD_PROJECT;
  const ready = await ensureJavaCommandsAvailable([command]);
  Logger.log(`Java build command ready: ${command} (${ready})`);
  if (token?.isCancellationRequested) return JavaCompileWorkspaceStatus.cancelled;
  // Preserve best-effort workspace builds, but never widen a project build.
  if (!ready && !isWorkspace) return undefined;

  const tryBuild = async (full: boolean): Promise<number | undefined> => {
    try {
      Logger.log(`Invoking ${command} - ${full ? 'full' : 'incremental'} build`);
      const status = isWorkspace
        ? await requestWorkspaceBuild(full, token)
        : await requestProjectBuild(target, full, token);
      Logger.log(`${command} returned: ${String(status)}`);
      return status;
    } catch (error) {
      if (token?.isCancellationRequested || isRequestCancelled(error)) {
        return JavaCompileWorkspaceStatus.cancelled;
      }
      Logger.log(
        `Error during ${command}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return undefined;
    }
  };

  const start = Date.now();
  let status = await tryBuild(false);
  if (token?.isCancellationRequested || status === JavaCompileWorkspaceStatus.cancelled) {
    return JavaCompileWorkspaceStatus.cancelled;
  }
  if (status !== JavaCompileWorkspaceStatus.succeeded) {
    status = await tryBuild(true);
  }
  if (token?.isCancellationRequested) return JavaCompileWorkspaceStatus.cancelled;

  const result = normalizeCompileStatus(status);
  Logger.log(`Build duration: ${Date.now() - start} ms (mode=auto, result=${String(result)})`);
  return result;
}

function isRequestCancelled(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === LSP_REQUEST_CANCELLED
  );
}

// The service returns zero on success. Only success and failure swap values.
function normalizeCompileStatus(status: number | undefined): number | undefined {
  if (status === JavaCompileWorkspaceStatus.succeeded) return 0;
  if (status === JavaCompileWorkspaceStatus.failed) return 1;
  return status;
}

export function canAnalyzeProjectAfterBuild(result: number | undefined): boolean {
  // Errors in test sources can coexist with usable production classes.
  return result === 0 || result === JavaCompileWorkspaceStatus.withError;
}
