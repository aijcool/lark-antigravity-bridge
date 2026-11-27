import { existsSync } from "node:fs";
import { configFromLarkChannel, readLarkChannelProfile, saveConfig, tryLoadConfig, type BridgeConfig } from "./config.js";
import { configPath } from "./paths.js";

export async function initFromLarkChannel(opts: { profile?: string; force?: boolean }): Promise<BridgeConfig> {
  const existing = await tryLoadConfig();
  if (existing && !opts.force) {
    throw new Error(`Config already exists at ${configPath()}. Pass --force to overwrite (secrets are not stored in this file).`);
  }
  const slice = await readLarkChannelProfile(opts.profile);
  const cfg = configFromLarkChannel(slice);
  if (!existsSync(cfg.workspaces.default)) {
    cfg.workspaces.default = process.cwd();
  }
  await saveConfig(cfg);
  return cfg;
}

export async function initFromFlags(opts: {
  appId: string;
  tenant?: "feishu" | "lark";
  workspace?: string;
  force?: boolean;
}): Promise<BridgeConfig> {
  const existing = await tryLoadConfig();
  if (existing && !opts.force) {
    throw new Error(`Config already exists at ${configPath()}. Pass --force to overwrite.`);
  }
  const cfg: BridgeConfig = {
    schemaVersion: 1,
    tenant: opts.tenant ?? "feishu",
    accounts: {
      app: {
        id: opts.appId,
        secretSource: { type: "env" },
      },
    },
    agy: {
      bin: "agy",
      mode: "auto",
      dangerouslySkipPermissions: true,
      extraArgs: [],
    },
    access: {
      owners: [],
      allowedUsers: [],
      allowedChats: [],
      admins: [],
      requireMentionInGroup: true,
    },
    workspaces: {
      default: opts.workspace || process.cwd(),
      named: {},
    },
  };
  await saveConfig(cfg);
  return cfg;
}
