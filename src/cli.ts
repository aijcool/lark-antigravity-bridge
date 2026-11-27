import { Command } from "commander";
import { loadConfig, tryLoadConfig } from "./config.js";
import { configPath, homeDir } from "./paths.js";
import { resolveAppSecret } from "./secrets.js";
import { createLarkClients, fetchBotIdentity } from "./lark/client.js";
import { BridgeRuntime } from "./bot/runtime.js";
import { daemonStatus, startDaemon, stopDaemon, unregisterDaemon } from "./daemon/service.js";
import { runDoctor } from "./doctor.js";
import { initFromFlags, initFromLarkChannel } from "./init.js";
import { log } from "./logger.js";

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
    appId: cfg.accounts.app.id,
    tenant: cfg.tenant,
    bot: identity.name || null,
    home: homeDir(),
  });

  const { EventDispatcher } = await import("@larksuiteoapi/node-sdk");
  const dispatcher = new EventDispatcher({}).register({
    "im.message.receive_v1": async (data) => {
      runtime.handleMessageEvent(data);
    },
  });

  await wsClient.start({ eventDispatcher: dispatcher });
}

async function main(): Promise<void> {
  const program = new Command();
  program
    .name("lark-antigravity-bridge")
    .description("Bridge Feishu/Lark messenger with the local Antigravity CLI (agy)")
    .version("0.1.0");

  program
    .command("init")
    .description("Create ~/.lark-antigravity/config.json")
    .option("--import-lark-channel", "Import app id, access lists, and workspace from an existing lark-channel-bridge profile")
    .option("--profile <name>", "lark-channel-bridge profile to import (defaults to the active profile)")
    .option("--app-id <id>", "Feishu/Lark app id (used when not importing)")
    .option("--tenant <tenant>", "feishu or lark", "feishu")
    .option("--workspace <path>", "default working directory")
    .option("--force", "overwrite an existing config file")
    .action(async (opts) => {
      if (opts.importLarkChannel) {
        const cfg = await initFromLarkChannel({ profile: opts.profile, force: Boolean(opts.force) });
        console.log(`Wrote ${configPath()}`);
        console.log(`Imported app ${cfg.accounts.app.id} from lark-channel profile ${cfg.accounts.app.secretSource.profile}`);
        console.log("App Secret stays in the existing lark-channel-bridge keystore; it is not copied into this file.");
        return;
      }
      if (!opts.appId) {
        throw new Error("Pass --import-lark-channel or --app-id <id>");
      }
      const tenant = opts.tenant === "lark" ? "lark" : "feishu";
      await initFromFlags({
        appId: opts.appId,
        tenant,
        workspace: opts.workspace,
        force: Boolean(opts.force),
      });
      console.log(`Wrote ${configPath()}`);
      console.log("Set FEISHU_APP_SECRET (or LARK_APP_SECRET) in the environment before running.");
    });

  program.command("run").description("Run the bridge in the foreground").action(cmdRun);

  program
    .command("start")
    .description("Install and start a macOS launchd user agent")
    .action(async () => {
      const cfg = await tryLoadConfig();
      if (!cfg) throw new Error(`No config at ${configPath()}. Run init first.`);
      await startDaemon();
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
      await startDaemon();
      console.log(await daemonStatus());
    });

  program.command("status").description("Show the OS service status").action(async () => {
    console.log(await daemonStatus());
  });

  program
    .command("unregister")
    .description("Stop the service and delete the launchd plist")
    .action(async () => {
      await unregisterDaemon();
      console.log("Unregistered.");
    });

  program.command("doctor").description("Check config, secret resolution, and agy without printing secrets").action(async () => {
    const code = await runDoctor();
    process.exitCode = code;
  });

  await program.parseAsync(process.argv);
}

main().catch((err) => {
  console.error(`Error: ${(err as Error).message}`);
  process.exit(1);
});
