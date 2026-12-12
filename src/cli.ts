import { Command } from "commander";
import { loadConfig, saveConfig, tryLoadConfig } from "./config.js";
import { configPath, homeDir } from "./paths.js";
import { resolveAppSecret } from "./secrets.js";
import { createLarkClients, fetchBotIdentity } from "./lark/client.js";
import { BridgeRuntime } from "./bot/runtime.js";
import {
  daemonStatus,
  isDaemonLoaded,
  readPlistEntryPath,
  startDaemon,
  stopDaemon,
  unregisterDaemon,
} from "./daemon/service.js";
import { runDoctor } from "./doctor.js";
import { initFromFlags, initFromLarkChannel } from "./init.js";
import { log } from "./logger.js";
import {
  checkLatestVersion,
  currentVersionSync,
  installLatestRuntime,
} from "./updater.js";
import { installAntigravitySkill } from "./skill.js";

async function cmdRun(): Promise<void> {
  const cfg = await loadConfig();
  if (!cfg.accounts.app.id) {
    throw new Error(`accounts.app.id is empty in ${configPath()}. Run init first.`);
  }
  const appSecret = await resolveAppSecret(cfg);
  const { client, wsClient } = createLarkClients({
    appId: cfg.accounts.app.id,
    appSecret,
    tenant: cfg.tenant,
  });
  const identity = await fetchBotIdentity(client, cfg.accounts.app.id);
  const runtime = new BridgeRuntime(cfg, client, identity);
  await runtime.start();
  log.info("starting websocket long connection", {
    version: currentVersionSync(),
    appId: cfg.accounts.app.id,
    tenant: cfg.tenant,
    bot: identity.name || null,
    home: homeDir(),
  });

  const { EventDispatcher } = await import("@larksuiteoapi/node-sdk");
  const noop = async () => {};
  const dispatcher = new EventDispatcher({ loggerLevel: 3 }).register({
    "im.message.receive_v1": async (data) => {
      runtime.handleMessageEvent(data);
    },
    // Silence noisy warnings for auxiliary events subscribed on the same Feishu app
    "im.message.message_read_v1": noop,
    "im.chat.access_event.bot_p2p_chat_entered_v1": noop,
    "im.message.reaction.created_v1": noop,
    "im.message.reaction.deleted_v1": noop,
  });

  await wsClient.start({ eventDispatcher: dispatcher });
}

async function main(): Promise<void> {
  const program = new Command();
  program
    .name("lark-antigravity-bridge")
    .description("Bridge Feishu/Lark messenger with the local Antigravity CLI (agy)")
    .version(currentVersionSync());

  program
    .command("init")
    .description("Create ~/.lark-antigravity/config.json")
    .option("--import-lark-channel", "Import app id, access lists, and workspace from an existing lark-channel-bridge profile")
    .option("--profile <name>", "lark-channel-bridge profile to import (defaults to the active profile)")
    .option("--app-id <id>", "Feishu/Lark app id (used when not importing)")
    .option("--tenant <tenant>", "feishu or lark", "feishu")
    .option("--workspace <path>", "default working directory")
    .option("--auto-update", "enable unattended idle background updates")
    .option("--install-skill", "also install SKILL.md into ~/.gemini/config/skills/lark-antigravity-bridge")
    .option("--force", "overwrite an existing config file")
    .action(async (opts) => {
      if (opts.importLarkChannel) {
        const cfg = await initFromLarkChannel({
          profile: opts.profile,
          force: Boolean(opts.force),
          autoUpdate: opts.autoUpdate ? true : undefined,
        });
        console.log(`Wrote ${configPath()}`);
        console.log(`Imported app ${cfg.accounts.app.id} from lark-channel profile ${cfg.accounts.app.secretSource.profile}`);
        console.log("App Secret stays in the existing lark-channel-bridge keystore; it is not copied into this file.");
      } else {
        if (!opts.appId) {
          throw new Error("Pass --import-lark-channel or --app-id <id>");
        }
        const tenant = opts.tenant === "lark" ? "lark" : "feishu";
        await initFromFlags({
          appId: opts.appId,
          tenant,
          workspace: opts.workspace,
          force: Boolean(opts.force),
          autoUpdate: opts.autoUpdate ? true : undefined,
        });
        console.log(`Wrote ${configPath()}`);
        console.log("Set FEISHU_APP_SECRET (or LARK_APP_SECRET) in the environment before running.");
      }
      if (opts.installSkill) {
        const dest = await installAntigravitySkill();
        console.log(`Installed Antigravity skill to ${dest}`);
      }
    });

  program.command("run").description("Run the bridge in the foreground").action(cmdRun);

  program
    .command("start")
    .description("Install and start a macOS launchd user agent (auto-persists runtime when invoked via npx)")
    .action(async () => {
      const cfg = await tryLoadConfig();
      if (!cfg) throw new Error(`No config at ${configPath()}. Run init first.`);
      const res = await startDaemon();
      if (res.materialized) {
        console.log(`Persisted npx runtime to ${res.entryPath}`);
      }
      console.log(await daemonStatus());
    });

  program
    .command("stop")
    .description("Stop the macOS launchd user agent (plist stays)")
    .action(async () => {
      await stopDaemon();
      console.log("Stopped.");
      console.log(await daemonStatus());
    });

  program
    .command("restart")
    .description("Restart the macOS launchd user agent")
    .action(async () => {
      const existingEntry = await readPlistEntryPath();
      await startDaemon(existingEntry ? { entryPath: existingEntry } : undefined);
      console.log(await daemonStatus());
    });

  program
    .command("status")
    .description("Show the OS service status and check for updates")
    .action(async () => {
      console.log(await daemonStatus());
      const ver = await checkLatestVersion({ timeoutMs: 2500 });
      if (ver.hasUpdate && ver.latest) {
        console.log(
          `\nUpdate available: v${ver.current} -> v${ver.latest} (${ver.source}). Run \`lark-antigravity-bridge update\` to upgrade.`,
        );
      } else {
        console.log(`  version: v${ver.current}${ver.latest ? ` (latest on ${ver.source})` : ""}`);
      }
    });

  program
    .command("unregister")
    .description("Stop the service and delete the launchd plist")
    .action(async () => {
      await unregisterDaemon();
      console.log("Unregistered.");
    });

  program
    .command("update")
    .description("Check for updates and install the latest version into ~/.lark-antigravity/runtime")
    .option("--check", "only check whether a newer version is available without installing")
    .option("--source <source>", "package source: auto, npm, or github", "auto")
    .option("--force", "reinstall even if current version already matches latest")
    .option("--restart", "restart the macOS launchd service after updating")
    .action(async (opts) => {
      const check = await checkLatestVersion({ timeoutMs: 4000 });
      console.log(
        `Current: v${check.current}${check.latest ? ` | Latest (${check.source}): v${check.latest}` : " | Remote version unreachable"}`,
      );
      if (opts.check) {
        return;
      }
      if (!opts.force && check.latest && !check.hasUpdate) {
        console.log("Already up to date.");
        return;
      }
      const source =
        opts.source === "npm" || opts.source === "github" ? opts.source : "auto";
      console.log(`Installing latest runtime (source: ${source})...`);
      const installed = await installLatestRuntime({ source });
      console.log(`Installed v${installed.version} from ${installed.source} at ${installed.entryPath}`);

      if (opts.restart || (await isDaemonLoaded())) {
        await startDaemon({ entryPath: installed.entryPath });
        console.log("Restarted launchd daemon onto updated runtime:");
        console.log(await daemonStatus());
      }
    });

  program
    .command("auto-update")
    .description("Configure periodic update check and idle automatic self-update (on | off | status)")
    .argument("[mode]", "on, off, or status", "status")
    .action(async (mode: string) => {
      const cfg = await loadConfig();
      const normalized = mode.trim().toLowerCase();
      if (normalized === "on" || normalized === "enable") {
        cfg.autoUpdate.check = true;
        cfg.autoUpdate.apply = true;
        await saveConfig(cfg);
        console.log(`Enabled idle automatic self-update in ${configPath()} (checks every ${cfg.autoUpdate.intervalHours}h).`);
        return;
      }
      if (normalized === "off" || normalized === "disable") {
        cfg.autoUpdate.apply = false;
        await saveConfig(cfg);
        console.log(`Disabled automatic self-update in ${configPath()} (version check notifications remain ${cfg.autoUpdate.check ? "on" : "off"}).`);
        return;
      }
      console.log(
        `autoUpdate: check=${cfg.autoUpdate.check}, apply=${cfg.autoUpdate.apply}, intervalHours=${cfg.autoUpdate.intervalHours}`,
      );
    });

  program
    .command("install-skill")
    .description("Install bundled SKILL.md into ~/.gemini/config/skills/lark-antigravity-bridge/")
    .action(async () => {
      const dest = await installAntigravitySkill();
      console.log(`Installed Antigravity skill to ${dest}`);
    });

  program
    .command("doctor")
    .description("Check config, secret resolution, version, and agy without printing secrets")
    .action(async () => {
      const code = await runDoctor();
      process.exitCode = code;
    });

  await program.parseAsync(process.argv);
}

main().catch((err) => {
  console.error(`Error: ${(err as Error).message}`);
  process.exit(1);
});
