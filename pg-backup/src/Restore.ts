import { dirname, join, relative } from "node:path";
import S3Storage from "./storage/S3Storage.js"
// import { promises } from "node:timers";
import { spawnPromise } from "./spawnPromise.js";
import { opendir } from "node:fs/promises";
import { globalEnv } from "./globalEnv.js";
import { existsSync } from "node:fs";
// import FileHelper from "./FileHelper.js";
import SevenZip from "./SevenZip.js";
import TaskManager from "./storage/TaskManager.js";

export default class Restore {

    storage = new S3Storage();

    constructor() {

    }

    async restore() {

        let config = await this.storage.getConfig();

        let folder = process.env.PG_RESTORE_DAY || config.latest;
        if(!folder) {
            console.log(`No backups exist to restore... `)
            return;
        }
        
        const pgRestore = globalEnv.folders.restore;

        // load all into a temp folder...
        const tmpRoot = "/tmp/backups/" + Date.now();



        // folder = restoreFolder;

        // this will keep copy but force recovered database to
        // take full backup
        await this.storage.saveConfig(config, "config." + Date.now() + ".json")

        // due to nature of backups stored...
        // we need to replace time for root backup as 0z

        const tm = new TaskManager();
        tm.rateLimit = 10;
        const tasks = []; 

        // download everything...
        for await(const { cloudPath } of this.storage.list(folder)) {
            tasks.push(tm.queueRun(async () => {
                const sZipFilePath = join(tmpRoot, cloudPath) + "_downloaded.7z";
                await this.storage.download({ cloudPath, localPath: sZipFilePath });

                const cloudFolder = relative(folder, dirname(cloudPath)) || "-0z";

                const localFolder = join(pgRestore, cloudFolder);

                await spawnPromise("mkdir", ["-p", localFolder]);

                await SevenZip.unzip({
                    input: sZipFilePath,
                    output: localFolder
                });

                await spawnPromise("rm", [sZipFilePath, "-rf"]);
            }));
        }

        await Promise.all(tasks);

        console.log(`[Backup] download complete. Preparing manifest list.`)

        const increments = [];

        using ds = await opendir(pgRestore, { recursive: true });
        for await(const d of ds) {
            if (d.isDirectory()) {
                const incFolder = join(d.parentPath, d.name);
                const manifest = join(incFolder, "backup_label");
                if (existsSync(manifest)) {
                    increments.push(incFolder);
                }
            }
        }
        increments.sort((a, b) => a.localeCompare(b));

        await spawnPromise("pg_combinebackup", [
            "-o",
            globalEnv.folders.data,
            ... increments
        ]);

        await this.moveOldBackup(folder);

        await spawnPromise("touch", [`${globalEnv.folders.data}/recovery.signal`]);

        await this.storage.saveConfig({
            // save empty..
            latest: config.latest
            // this will ensure
            // new full backup
        })        

    }

    async moveOldBackup(folder) {
                // we need to change latest to latest.restore...
        const restoreFolder = folder + ".restore";

        // if we have restore folder and folder, we need to delete restore folder
        if(await this.storage.has(folder + "/backup.7z")) {
            if (await this.storage.has(restoreFolder + "/backup.7z")) {
                // delete move entire restore folder...
                await this.storage.move(restoreFolder, restoreFolder + "." + Date.now());
            }
        } else {
            console.log(`No backup exists to restore, config file exists but folder doesn't.`);
            return;
        }

        await this.storage.move(folder, restoreFolder);

        // need to move wal as well..
        await this.storage.move("wal.restore", "wal.restore." + Date.now());
        await this.storage.move("wal", "wal.restore");
    }
}