import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { configPath, larkChannelHome } from "./paths.js";

export type Tenant = "feishu" | "lark";
export type AgyMode = "auto" | "accept-edits" | "plan";

export interface AccessConfig {
  owners: string[];
  allowedUsers: string[];
  allowedChats: string[];
  admins: string[];
  requireMentionInGroup: boolean;
}

export interface SecretSource {
  type: "env" | "lark-channel" | "command";
  profile?: string;
  command?: string;
  args?: string[];
}

export interface AutoUpdateConfig {
  /** Periodically check npm/GitHub for a newer release (default true). */
  check: boolean;
  /** Automatically download & hot-restart into ~/.lark-antigravity/runtime when idle (default false). */
  apply: boolean;
  /** Check interval in hours (default 12). */
  intervalHours: number;
}

export interface BridgeConfig {
  schemaVersion: 1;
  tenant: Tenant;
  accounts: {
    app: {
      id: string;
      secretSource: SecretSource;
    };
  };
  agy: {
    bin: string;
    mode: AgyMode;
    dangerouslySkipPermissions: boolean;
    extraArgs: string[];
    model?: string;
    /** Kill hung agy runs after N seconds of zero stdout/stderr activity (default 900 = 15m; 0 disables). */
    idleTimeoutSec: number;
  };
  autoUpdate: AutoUpdateConfig;
  access: AccessConfig;
  workspaces: {
    default: string;
    named: Record<string, string>;
  };
}

export const DEFAULT_CONFIG: BridgeConfig = {
  schemaVersion: 1,
  tenant: "feishu",
  accounts: {
    app: {
      id: "",
      secretSource: { type: "env" },
    },
  },
  agy: {
    bin: "agy",
    mode: "auto",
    dangerouslySkipPermissions: true,
    extraArgs: [],
    idleTimeoutSec: 900,
  },
  autoUpdate: {
    check: true,
    apply: false,
    intervalHours: 12,
  },
  access: {
    owners: [],
    allowedUsers: [],
    allowedChats: [],
    admins: [],
    requireMentionInGroup: true,
  },
  workspaces: {
    default: process.cwd(),
    named: {},
  },
};

export async function loadConfig(path = configPath()): Promise<BridgeConfig> {
  const raw = await readFile(path, "utf8");
  const parsed = JSON.parse(raw) as Partial<BridgeConfig>;
  return mergeConfig(DEFAULT_CONFIG, parsed);
}

export async function tryLoadConfig(path = configPath()): Promise<BridgeConfig | null> {
  try {
    return await loadConfig(path);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    throw err;
  }
}

export async function saveConfig(cfg: BridgeConfig, path = configPath()): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const text = `${JSON.stringify(cfg, null, 2)}\n`;
  await writeFile(path, text, { encoding: "utf8", mode: 0o600 });
}

function mergeConfig(base: BridgeConfig, partial: Partial<BridgeConfig>): BridgeConfig {
  const rawIdle = partial.agy?.idleTimeoutSec;
  const idleTimeoutSec =
    typeof rawIdle === "number" && Number.isFinite(rawIdle) && rawIdle >= 0
      ? rawIdle
      : base.agy.idleTimeoutSec;

  const rawInterval = partial.autoUpdate?.intervalHours;
  const intervalHours =
    typeof rawInterval === "number" && Number.isFinite(rawInterval) && rawInterval >= 1
      ? rawInterval
      : base.autoUpdate.intervalHours;

  return {
    schemaVersion: 1,
    tenant: partial.tenant === "lark" ? "lark" : "feishu",
    accounts: {
      app: {
        id: partial.accounts?.app?.id ?? base.accounts.app.id,
        secretSource: {
          type: partial.accounts?.app?.secretSource?.type ?? base.accounts.app.secretSource.type,
          profile: partial.accounts?.app?.secretSource?.profile ?? base.accounts.app.secretSource.profile,
          command: partial.accounts?.app?.secretSource?.command ?? base.accounts.app.secretSource.command,
          args: partial.accounts?.app?.secretSource?.args ?? base.accounts.app.secretSource.args,
        },
      },
    },
    agy: {
      bin: partial.agy?.bin ?? base.agy.bin,
      mode: partial.agy?.mode ?? base.agy.mode,
      dangerouslySkipPermissions: partial.agy?.dangerouslySkipPermissions ?? base.agy.dangerouslySkipPermissions,
      extraArgs: partial.agy?.extraArgs ?? base.agy.extraArgs,
      model: partial.agy?.model ?? base.agy.model,
      idleTimeoutSec,
    },
    autoUpdate: {
      check: partial.autoUpdate?.check ?? base.autoUpdate.check,
      apply: partial.autoUpdate?.apply ?? base.autoUpdate.apply,
      intervalHours,
    },
    access: {
      owners: partial.access?.owners ?? base.access.owners,
      allowedUsers: partial.access?.allowedUsers ?? base.access.allowedUsers,
      allowedChats: partial.access?.allowedChats ?? base.access.allowedChats,
      admins: partial.access?.admins ?? base.access.admins,
      requireMentionInGroup: partial.access?.requireMentionInGroup ?? base.access.requireMentionInGroup,
    },
    workspaces: {
      default: partial.workspaces?.default ?? base.workspaces.default,
      named: { ...base.workspaces.named, ...(partial.workspaces?.named ?? {}) },
    },
  };
}

export interface LarkChannelProfileSlice {
  appId: string;
  tenant: Tenant;
  access: AccessConfig;
  defaultWorkspace: string;
  agentKind?: string;
  profileName: string;
}

export async function readLarkChannelProfile(profileName?: string): Promise<LarkChannelProfileSlice> {
  const root = larkChannelHome();
  const cfgPath = `${root}/config.json`;
  const raw = JSON.parse(await readFile(cfgPath, "utf8")) as {
    activeProfile?: string;
    profiles?: Record<string, Record<string, unknown>>;
  };
  const name = profileName || raw.activeProfile || Object.keys(raw.profiles ?? {})[0];
  if (!name || !raw.profiles?.[name]) {
    throw new Error(`No lark-channel-bridge profile found (looked in ${cfgPath})`);
  }
  const profile = raw.profiles[name] as {
    agentKind?: string;
    accounts?: { app?: { id?: string; tenant?: string } };
    access?: {
      allowedUsers?: string[];
      allowedChats?: string[];
      admins?: string[];
      requireMentionInGroup?: boolean;
    };
    workspaces?: { default?: string };
  };
  const appId = profile.accounts?.app?.id;
  if (!appId) throw new Error(`Profile "${name}" has no accounts.app.id`);
  const tenant = profile.accounts?.app?.tenant === "lark" ? "lark" : "feishu";
  return {
    appId,
    tenant,
    profileName: name,
    agentKind: profile.agentKind,
    defaultWorkspace: profile.workspaces?.default || process.cwd(),
    access: {
      owners: profile.access?.admins ?? [],
      allowedUsers: profile.access?.allowedUsers ?? [],
      allowedChats: profile.access?.allowedChats ?? [],
      admins: profile.access?.admins ?? [],
      requireMentionInGroup: profile.access?.requireMentionInGroup ?? true,
    },
  };
}

export function configFromLarkChannel(slice: LarkChannelProfileSlice): BridgeConfig {
  return {
    ...DEFAULT_CONFIG,
    tenant: slice.tenant,
    accounts: {
      app: {
        id: slice.appId,
        secretSource: { type: "lark-channel", profile: slice.profileName },
      },
    },
    access: slice.access,
    workspaces: {
      default: slice.defaultWorkspace,
      named: {},
    },
  };
}
