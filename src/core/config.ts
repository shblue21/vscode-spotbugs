import { workspace, ExtensionContext, Uri } from 'vscode';
import * as path from 'path';
import { SETTINGS_SECTION, settingKeys } from '../constants/settings';
import { Logger } from './logger';
import {
  readPluginConfiguration,
  type ConfiguredPlugin,
  readScopedSetting,
  parseDetectorOverrides,
  type DetectorOverrides,
  type PluginConfigurationState,
} from '../services/pluginConfiguration';
import type { AnalysisError, AnalysisPlugin } from '../model/analysisProtocol';
import type { AnalysisSelection } from '../model/analysisPlan';
import { readProjectBaselinePaths } from '../services/pathSetting';
import { samePath, uniquePaths } from '../workspace/pathIdentity';

export interface AnalysisSettings {
  effort: string;
  minimumConfidence?: unknown;
  priorityThreshold?: number;
  extraAuxClasspaths?: string[];
  includeFilterPaths?: string[];
  excludeFilterPaths?: string[];
  excludeBaselineBugsPaths?: string[];
  plugins?: AnalysisPlugin[];
  detectors?: DetectorOverrides;
  configurationError?: AnalysisError;
}

export class Config {
  public effort!: string;
  public minimumConfidence?: unknown;
  // Future-ready fields (optional; only sent when defined)
  public priorityThreshold?: number;
  public extraAuxClasspaths?: string[];
  public includeFilterPaths?: string[];
  public excludeFilterPaths?: string[];
  public excludeBaselineBugsPaths?: string[];
  public projectBaselinePaths!: string[];
  private pluginConfiguration!: PluginConfigurationState;
  public revealSourceOnSelection!: boolean;

  public constructor(_ctx: ExtensionContext) {
    this.init();
  }

  public init() {
    const config = workspace.getConfiguration(SETTINGS_SECTION);

    // Normalize to lowercase: min | default | max
    const effort = config.get<string>(settingKeys.analysisEffort) ?? 'default';
    this.effort = (effort || 'default').toLowerCase();

    this.minimumConfidence = config.get<unknown>(settingKeys.analysisMinimumConfidence);

    const pt = config.get<unknown>(settingKeys.analysisPriorityThreshold);
    this.priorityThreshold =
      typeof pt === 'number' && Number.isInteger(pt) && pt >= 1 && pt <= 20 ? pt : undefined;
    this.extraAuxClasspaths = this.readStringArray(
      config.get<unknown>(settingKeys.analysisExtraAuxClasspaths),
    );

    this.includeFilterPaths = this.readXmlPathArray(
      settingKeys.filtersIncludePaths,
      config.get<unknown>(settingKeys.filtersIncludePaths),
    );
    this.excludeFilterPaths = this.readXmlPathArray(
      settingKeys.filtersExcludePaths,
      config.get<unknown>(settingKeys.filtersExcludePaths),
    );
    this.excludeBaselineBugsPaths = this.readXmlPathArray(
      settingKeys.filtersExcludeBaselineBugsPaths,
      config.get<unknown>(settingKeys.filtersExcludeBaselineBugsPaths),
    );
    this.projectBaselinePaths = readProjectBaselinePaths();

    this.pluginConfiguration = readPluginConfiguration();

    const revealSourceOnSelection = config.get<boolean | undefined>(
      settingKeys.resultsRevealSourceOnSelection,
    );
    this.revealSourceOnSelection =
      typeof revealSourceOnSelection === 'boolean' ? revealSourceOnSelection : true;
  }

  // Resolve a workspace-relative path to absolute (best-effort)
  private resolveToAbsolute(p?: string, resource?: Uri): string | undefined {
    if (!p) return undefined;
    if (path.isAbsolute(p)) return p;

    const basePath = this.getResolutionBasePath(resource);
    if (!basePath) return p; // leave as-is if no workspace
    return path.resolve(basePath, p);
  }

  private readStringArray(raw: unknown): string[] | undefined {
    if (!Array.isArray(raw)) {
      return undefined;
    }
    const deduped = new Set<string>();
    for (const entry of raw) {
      if (typeof entry !== 'string') {
        continue;
      }
      const trimmed = entry.trim();
      if (trimmed.length > 0) {
        deduped.add(trimmed);
      }
    }
    const values = Array.from(deduped);
    return values.length > 0 ? values : undefined;
  }

  private readXmlPathArray(settingKey: string, raw: unknown): string[] | undefined {
    const values = this.readStringArray(raw);
    if (!values) {
      return undefined;
    }
    const xmlOnly: string[] = [];
    for (const value of values) {
      if (/\.xml$/i.test(value)) {
        xmlOnly.push(value);
      } else {
        Logger.log(
          `Ignoring non-XML value in ${SETTINGS_SECTION}.${settingKey}: "${value}" (expected *.xml)`,
        );
      }
    }
    return xmlOnly.length > 0 ? xmlOnly : undefined;
  }

  private getResolutionBasePath(resource?: Uri): string | undefined {
    const folders = workspace.workspaceFolders;
    // Workspace-relative settings also apply to external analysis targets.
    if (folders?.length === 1) {
      return folders[0].uri.fsPath;
    }

    const folder = resource ? workspace.getWorkspaceFolder(resource) : undefined;
    if (folder) {
      return folder.uri.fsPath;
    }

    if (resource?.scheme === 'file') {
      const candidate = resource.fsPath;
      if (candidate) {
        return path.extname(candidate) ? path.dirname(candidate) : candidate;
      }
    }

    return folders?.[0]?.uri.fsPath;
  }

  private resolvePathsToAbsolute(
    paths: string[] | undefined,
    resource?: Uri,
  ): string[] | undefined {
    if (!Array.isArray(paths) || paths.length === 0) {
      return undefined;
    }
    const resolved = new Set<string>();
    for (const entry of paths) {
      const absolute = this.resolveToAbsolute(entry, resource);
      if (absolute && absolute.trim().length > 0) {
        resolved.add(absolute);
      }
    }
    const values = Array.from(resolved);
    return values.length > 0 ? values : undefined;
  }

  public getAnalysisSettings(resource?: Uri, kind?: AnalysisSelection['kind']): AnalysisSettings {
    const settings: AnalysisSettings = {
      effort: this.effort,
      minimumConfidence: this.minimumConfidence,
    };
    if (typeof this.priorityThreshold === 'number') {
      settings.priorityThreshold = this.priorityThreshold;
    }
    const extraAuxClasspaths = this.resolvePathsToAbsolute(this.extraAuxClasspaths, resource);
    if (extraAuxClasspaths) {
      settings.extraAuxClasspaths = extraAuxClasspaths;
    }
    const includeFilterPaths = this.resolvePathsToAbsolute(this.includeFilterPaths, resource);
    if (includeFilterPaths) {
      settings.includeFilterPaths = includeFilterPaths;
    }
    const excludeFilterPaths = this.resolvePathsToAbsolute(this.excludeFilterPaths, resource);
    if (excludeFilterPaths) {
      settings.excludeFilterPaths = excludeFilterPaths;
    }
    const excludeBaselineBugsPaths = this.resolvePathsToAbsolute(
      this.excludeBaselineBugsPaths,
      resource,
    );
    if (excludeBaselineBugsPaths) {
      settings.excludeBaselineBugsPaths = excludeBaselineBugsPaths;
    }
    if (
      kind === 'project' &&
      this.projectBaselinePaths.length &&
      resource?.scheme === 'file' &&
      workspace.getWorkspaceFolder(resource)
    ) {
      const owned = this.projectBaselinePaths.filter((file) =>
        samePath(path.dirname(file), resource.fsPath),
      );
      if (owned.length) {
        settings.excludeBaselineBugsPaths = uniquePaths([
          ...(excludeBaselineBugsPaths ?? []),
          ...owned,
        ]);
      }
    }
    const plugins = this.getConfiguredPlugins(resource)
      .filter((plugin) => plugin.enabled)
      .map((plugin) => ({
        path: plugin.resolvedPath,
        detectors: plugin.detectors,
      }));
    if (this.pluginConfiguration.error) {
      settings.configurationError = {
        code: 'CFG_PLUGINS_INVALID',
        message: this.pluginConfiguration.error,
      };
    }
    try {
      settings.detectors = parseDetectorOverrides(
        readScopedSetting(settingKeys.analysisDetectors).value,
      );
    } catch (error) {
      settings.configurationError ??= {
        code: 'CFG_DETECTORS_INVALID',
        message: error instanceof Error ? error.message : String(error),
      };
    }
    if (plugins.length > 0) {
      settings.plugins = plugins;
    }
    return settings;
  }

  public getPluginConfigurationError(): string | undefined {
    return this.pluginConfiguration.error;
  }

  public getConfiguredPlugins(resource?: Uri): ConfiguredPlugin[] {
    const { registrations, target } = this.pluginConfiguration;
    return registrations.map((plugin) => ({
      ...plugin,
      detectors: { ...plugin.detectors },
      resolvedPath: this.resolveToAbsolute(plugin.path, resource)!,
      target,
    }));
  }
}
