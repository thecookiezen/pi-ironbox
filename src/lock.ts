// A cross-process lock over one file, for work that several Pi sessions may start at the same time.
//
// Node has no flock(2), so the lock is a file created atomically with a hard link: `link(pending, lock)`
// fails with EEXIST when the lock exists, and the lock is never seen without its content. The content names
// the holder's process, so a lock left behind by a process that died can be told from one still working,
// and taken over.

import { randomUUID } from "node:crypto";
import { link, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const DEFAULT_WAIT_MS = 30 * 60_000;
const POLL_MS = 250;

export type LockHolder = {
	pid: number;
	startedAt: string;
};

export type FileLockOptions = {
	activity: string;
	onLocked?: (holder: LockHolder) => void;
	waitMs?: number;
};

/**
 * Run `critical` while holding the lock at `lockPath`. A lock whose holder is gone is taken over; one whose
 * holder is alive is waited for, up to `waitMs`, and then reported together with the file to remove.
 */
export async function withFileLock<T>(
	lockPath: string,
	options: FileLockOptions,
	critical: () => Promise<T>,
): Promise<T> {
	await mkdir(path.dirname(lockPath), { recursive: true });
	const waitMs = options.waitMs ?? DEFAULT_WAIT_MS;
	const deadline = Date.now() + waitMs;
	let announced = false;
	while (!(await takeLock(lockPath))) {
		const holder = await lockHolder(lockPath);
		if (!holder) continue;
		if (!announced) {
			options.onLocked?.(holder);
			announced = true;
		}
		if (Date.now() >= deadline) {
			throw new Error(
				`Another process (pid ${holder.pid}) has been ${options.activity} since ${holder.startedAt} and still holds its lock after a wait of ${formatDuration(waitMs)}. If that process is gone, remove ${lockPath} and try again.`,
			);
		}
		await sleep(Math.min(POLL_MS, Math.max(deadline - Date.now(), 1)));
	}
	try {
		return await critical();
	} finally {
		await rm(lockPath, { force: true });
	}
}

async function takeLock(lockPath: string): Promise<boolean> {
	const pendingPath = `${lockPath}.${process.pid}-${randomUUID().slice(0, 8)}`;
	const holder: LockHolder = { pid: process.pid, startedAt: new Date().toISOString() };
	await writeFile(pendingPath, JSON.stringify(holder));
	try {
		await link(pendingPath, lockPath);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		return false;
	} finally {
		await rm(pendingPath, { force: true });
	}
}

async function lockHolder(lockPath: string): Promise<LockHolder | undefined> {
	const holder = (await readFile(lockPath, "utf8")
		.then((content) => JSON.parse(content))
		.catch(() => undefined)) as Partial<LockHolder> | undefined;
	const { pid, startedAt } = holder ?? {};
	if (typeof pid === "number" && Number.isInteger(pid) && pid > 0 && typeof startedAt === "string" && isAlive(pid)) {
		return { pid, startedAt };
	}
	await rm(lockPath, { force: true });
	return undefined;
}

/** Whether a process of this user exists: a lock or a registry entry it left behind is not stale while it does. */
export function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// A process of another user exists as far as this one may tell.
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function formatDuration(ms: number): string {
	return ms < 1000 ? `${Math.round(ms)}ms` : `${Math.round(ms / 1000)}s`;
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}
