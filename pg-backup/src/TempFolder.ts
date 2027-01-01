import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { spawnPromise } from "./spawnPromise.js";

const root = "/cache/pg-backups/";

export default class TempFolder {

    static async cleanOld() {
        
        await spawnPromise("rm", [root + "/*", "-rf"]);
    }

    public readonly folder: string;

    constructor() {
        this.folder = join(root, "pg-backup-" + Date.now());
        mkdirSync(this.folder, { recursive: true });
    }

    async [Symbol.asyncDispose]() {
        await spawnPromise("rm", [this.folder, "-rf"]);
    }

}