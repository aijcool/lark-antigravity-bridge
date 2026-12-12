import { existsSync } from "node:fs";
import { copyFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { antigravitySkillDir, packageRootDir } from "./paths.js";

export async function installAntigravitySkill(opts?: { targetDir?: string }): Promise<string> {
  const src = join(packageRootDir(), "skills", "lark-antigravity-bridge", "SKILL.md");
  if (!existsSync(src)) {
    throw new Error(`Bundled SKILL.md not found at ${src}`);
  }
  const destDir = opts?.targetDir ?? antigravitySkillDir();
  await mkdir(destDir, { recursive: true });
  const dest = join(destDir, "SKILL.md");
  await copyFile(src, dest);
  return dest;
}
