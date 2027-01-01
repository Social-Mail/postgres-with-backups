import { mkdir, writeFile } from "node:fs/promises";
import { globalEnv } from "../globalEnv.js";
import BaseStorage from "./BaseStorage.js";
import { S3Client, GetObjectCommand, PutObjectCommand, HeadObjectCommand, ListObjectsV2Command, NoSuchKey, DeleteObjectCommand } from "@aws-sdk/client-s3";
import { Readable } from "node:stream";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import CRC from "./CRC.js";
import S3Upload from "./S3Upload.js";
import S3Copy from "./S3Copy.js";
import TaskManager from "./TaskManager.js";

export default class S3Storage extends BaseStorage {
    client: S3Client;
    bucket: string;
    prefix: string;
    folder: string;

    constructor() {
        super();
        const { endpoint, accessKeyId, secretAccessKey, region, bucket, folder } = globalEnv.s3;

        this.bucket = bucket;
        this.folder = folder;
        this.client = new S3Client({
            endpoint,
            credentials: {
                accessKeyId,
                secretAccessKey
            },
            forcePathStyle: endpoint ? true : false,
            region,
        });
    }

    async getConfig(name = "config.json") {
        const Key = join(this.folder, name);
        try {
            
            const r = await this.client.send(new GetObjectCommand({
                Bucket: this.bucket,
                Key
            }));
            return JSON.parse(await r.Body.transformToString());
        } catch (error) {
             if (error instanceof NoSuchKey || error.name === 'NoSuchKey') {
                console.error(`Config does not exist at ${Key}`);
                return {}; // File does not exist
            }
            console.error(`Failed to download config from ${Key}`);
            console.error(error);
            return {};
        }
    }

    async saveConfig(config: any, name = "config.json"): Promise<void> {
        const Key = join(this.folder, name);
        const Body = JSON.stringify(config);
        const { latest, time} = config;
        console.log(`Saving config latest=${latest}, time=${time} at ${Key}`);

        await this.client.send(new PutObjectCommand({
            Bucket: this.bucket,
            Key,
            Body
        }));
    }

    async download({ cloudPath, localPath }): Promise<void> {
        const Key = join(this.folder, cloudPath);
        console.log(`Downloading ${cloudPath} to ${localPath}`);
        const r = await this.client.send(new GetObjectCommand({
            Bucket: this.bucket,
            Key,
        }));
        const dir = dirname(localPath);
        if (!existsSync(dir)) {
            await mkdir(dir, { recursive: true });
        }
        await writeFile(localPath, r.Body as Readable);
    }

    async upload({ cloudPath, localPath }) {
        const Key = join(this.folder, cloudPath);

        const uploadRequest = new S3Upload(
            this.client,
            {
                Bucket: this.bucket,
                Key,
                filePath: localPath
            }
        );
        await uploadRequest.upload();
    }

    async move(folder: any, restoreFolder: string) {
        const list = [];

        const tm = new TaskManager();
        tm.rateLimit = 40;

        const pendingTasks = [];

        for await(const key of this.list(folder)) {
            const newPath = join(restoreFolder, key.cloudPath.substring(folder.length));
            list.push(join(this.folder, key.cloudPath));
            const copy = new S3Copy(this.client, {
                SourceBucket: this.bucket,
                SourceKey: join(this.folder, key.cloudPath),
                Bucket: this.bucket,
                Key: join(this.folder, newPath)
            });
            pendingTasks.push(tm.queueRun(() => copy.upload()));
        }
        await Promise.all(pendingTasks);
        pendingTasks.length = 0;

        for(const Key of list) {
            pendingTasks.push(tm.queueRun(() => this.client.send(new DeleteObjectCommand({
                Bucket: this.bucket,
                Key
            }))));
        }
        await Promise.all(pendingTasks);
    }



    async *list(cloudPath, signal?: AbortSignal, throwIfAborted = false) {
        const Prefix = join(this.folder, cloudPath);
        let ContinuationToken = void 0;
        for (; ;) {
            if (signal?.aborted) {
                if (throwIfAborted) {
                    signal.throwIfAborted();
                }
                break;
            }
            const command = new ListObjectsV2Command({
                Bucket: this.bucket,
                Prefix,
                ContinuationToken,
            });
            const result = await this.client.send(command);
            if(!result.Contents) {
                break;
            }
            for (const { Key, Size } of result.Contents) {
                if(Size <= 0) {
                    continue;
                }
                yield {
                    cloudPath: Key.substring(this.folder.length + 1),
                };
            }
            if (result.NextContinuationToken) {
                ContinuationToken = result.NextContinuationToken;
                continue;
            }
            break;
        }

    }

    async has(cloudPath) {
        const Key = join(this.folder, cloudPath);
        const command = new HeadObjectCommand({
            Bucket: this.bucket,
            Key,
        });
        try {
            await this.client.send(command);
            return true;
        } catch (error) {
            if (error.name === 'NotFound') {
                return false; // File does not exist
            }
            throw error;
        }

    }

    async exists(cloudPath, localPath) {
        const Key = join(this.folder, cloudPath);
        const command = new HeadObjectCommand({
            Bucket: this.bucket,
            ChecksumMode: "ENABLED",
            Key,
        });

        try {
            const ChecksumCRC64NVME = await CRC.CRC64NVME({ filePath: localPath });
            const result = await this.client.send(command);
            if(result.ChecksumCRC64NVME === ChecksumCRC64NVME) {
                return true;
            }
            console.log(`Checksum didn't match ${ChecksumCRC64NVME} !== ${result.ChecksumCRC64NVME}`);
        } catch (error) {
            if (error.name === 'NotFound') {
                return false; // File does not exist
            }
            // Handle other potential errors (e.g., permissions, network issues)
            console.error("Error checking file existence:", error);
            throw error;
        }
    }

}