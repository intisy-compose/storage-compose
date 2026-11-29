import { readFile, rename, writeFile } from "node:fs/promises";
import type { JoinDevice, JoinFolder, JoinNodeRequest, JoinRequest, JoinResponse } from "./api/types.js";
import { type SetupLayout, type SetupRecordResult, topDirectoryPath } from "./setupRepo.js";
import type { SyncthingDeviceConfig } from "./syncthing.js";
import type { WhoIs } from "./tailnet.js";

export class JoinError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** What the join needs of one Syncthing instance on this host. */
export interface JoinInstance {
  name: string;
  addresses: string[];
  myId(): Promise<string>;
  addDevice(device: SyncthingDeviceConfig): Promise<void>;
  shareFolder(folderId: string, deviceId: string): Promise<boolean>;
}

export interface JoinedDevice {
  name: string;
  syncthingDeviceId: string;
  os: JoinRequest["os"];
  nodes: JoinNodeRequest[];
  joinedAt: string;
  /** The owner of the device's entries; the name beside it is only shown, since a reused name would inherit a removed device's entries. */
  tailnetNodeId: string;
  tailnetName: string;
  setup: SetupRecordResult | null;
}

export interface JoinRecords {
  all(): Promise<Record<string, JoinedDevice>>;
  put(device: JoinedDevice): Promise<void>;
}

/** What an admitted join leaves behind: the shared local nodes build dropped, so the device shows at once, and an Activity entry in words. */
export interface JoinEffects {
  invalidate(): void;
  record(text: string): void;
}

export interface JoinDependencies {
  whois(address: string): Promise<WhoIs | null>;
  /** The logins whose untagged devices may join: this node's owner's and JOIN_ALLOWED_USERS. */
  allowedUsers(): Promise<string[]>;
  requiredTag: string;
  instances(): Promise<JoinInstance[]>;
  layout(): Promise<SetupLayout | null>;
  records: JoinRecords;
  /** Null when no setup repo is configured; the admission is then only in the local record. */
  recordInSetup: ((name: string, deviceId: string, root: string | null) => Promise<SetupRecordResult>) | null;
  now(): Date;
  effects: JoinEffects;
}

const deviceIdPattern = /^[A-Z2-7]{7}(-[A-Z2-7]{7}){7}$/;
const namePattern = /^[a-z0-9][a-z0-9-]*$/;
const operatingSystems = ["linux", "windows", "macos"];

/** A name the setup repo's layout takes as a device's section key. */
export function isDeviceName(value: string): boolean {
  return namePattern.test(value);
}

export function isDeviceId(value: string): boolean {
  return deviceIdPattern.test(value);
}

/** The node ID a device without a dashboard of its own is shown by, taken from its Syncthing device ID. */
export function joinedNodeId(deviceId: string): string {
  return `device-${deviceId.slice(0, 7).toLowerCase()}`;
}

/** Whether the caller is the tailnet node that joined as this device. */
export function isCallerDevice(device: JoinedDevice, caller: WhoIs): boolean {
  return caller.nodeId !== "" && device.tailnetNodeId === caller.nodeId;
}

/**
 * A caller not on our tailnet, or neither owned by an allowed user nor tagged for storage, is refused. The
 * caller may be known by several addresses (the proxied connection's local port, a forwarded tailnet
 * address); the first that tailscale knows names it.
 */
export async function admitCaller(dependencies: JoinDependencies, addresses: string[]): Promise<WhoIs> {
  if (addresses.length === 0) throw new JoinError(403, "the caller's tailnet address is unknown; join over the tailnet");
  let caller: WhoIs | null = null;
  for (const address of addresses) {
    caller = await dependencies.whois(address).catch(() => null);
    if (caller) break;
  }
  if (!caller) throw new JoinError(403, `${addresses.join(", ")} is not a device of this tailnet`);
  if (caller.tags.includes(dependencies.requiredTag)) return caller;
  const allowed = await dependencies.allowedUsers().catch((): string[] => []);
  if (caller.loginName && allowed.includes(caller.loginName)) return caller;
  const owners = allowed.length > 0 ? allowed.join(" or ") : "no known user (this node is tagged; set JOIN_ALLOWED_USERS)";
  throw new JoinError(403, `${caller.nodeName || addresses[0]} (${caller.loginName ?? "tagged " + caller.tags.join(", ")}) is neither owned by ${owners} nor tagged ${dependencies.requiredTag}`);
}

export function validateJoinRequest(body: unknown): JoinRequest {
  const request = (body ?? {}) as Partial<JoinRequest>;
  if (typeof request.name !== "string" || !isDeviceName(request.name)) throw new JoinError(400, "name must match [a-z0-9-]");
  if (typeof request.os !== "string" || !operatingSystems.includes(request.os)) throw new JoinError(400, "os must be linux, windows or macos");
  if (typeof request.syncthingDeviceId !== "string" || !isDeviceId(request.syncthingDeviceId)) throw new JoinError(400, "syncthingDeviceId is not a Syncthing device ID");
  if (!Array.isArray(request.nodes) || request.nodes.length === 0) throw new JoinError(400, "nodes must list at least one node");
  for (const node of request.nodes) {
    if (node?.kind !== "drive" && node?.kind !== "folder") throw new JoinError(400, "a node's kind must be drive or folder");
    if (typeof node.path !== "string" || !node.path) throw new JoinError(400, "a node needs a path");
    if (!Number.isInteger(node.threshold) || node.threshold < 0 || node.threshold > 100) throw new JoinError(400, "a node's threshold must be 0 to 100");
  }
  return request as JoinRequest;
}

/** A name already admitted, here or in the setup repo, under another real device ID. */
export function conflictingId(name: string, deviceId: string, layout: SetupLayout | null, records: Record<string, JoinedDevice>): string | null {
  const recorded = records[name]?.syncthingDeviceId;
  if (recorded && recorded !== deviceId) return recorded;
  const listed = layout?.devices.find((device) => device.name === name)?.id;
  if (listed && isDeviceId(listed) && listed !== deviceId) return listed;
  return null;
}

function joinPath(root: string, relativePath: string, os: JoinRequest["os"]): string {
  const separator = os === "windows" || /^[A-Za-z]:/.test(root) ? "\\" : "/";
  const parts = relativePath.split("/");
  return root.replace(/[\\/]+$/, "") + separator + parts.join(separator);
}

/**
 * The folders the device's thresholds admit, each placed on the node with the lowest threshold that
 * keeps it. A path is relative to the device's first node, as the join scripts resolve it, and
 * absolute on any other node. Priority 0 never leaves its node.
 */
export function admittedFolders(layout: SetupLayout | null, request: JoinRequest): JoinFolder[] {
  if (!layout) return [];
  const nodes = [...request.nodes].sort((left, right) => left.threshold - right.threshold);
  const folders: JoinFolder[] = [];
  for (const folder of layout.folders) {
    if (folder.priority <= 0 || folder.relativePath === topDirectoryPath) continue;
    const node = nodes.find((candidate) => folder.priority >= candidate.threshold);
    if (!node) continue;
    const path = node === request.nodes[0] ? folder.relativePath : joinPath(node.path, folder.relativePath, request.os);
    folders.push({ id: folder.id, path, type: "sendreceive" });
  }
  return folders;
}

async function shareWithInstances(instances: JoinInstance[], request: JoinRequest, folders: JoinFolder[]): Promise<JoinDevice[]> {
  const devices: JoinDevice[] = [];
  for (const instance of instances) {
    await instance.addDevice({ deviceID: request.syncthingDeviceId, name: request.name, addresses: ["dynamic"], introducer: false, autoAcceptFolders: false });
    for (const folder of folders) await instance.shareFolder(folder.id, request.syncthingDeviceId);
    devices.push({ name: instance.name, syncthingDeviceId: await instance.myId(), addresses: instance.addresses });
  }
  return devices;
}

function instanceNames(devices: JoinDevice[]): string {
  return devices.map((device) => device.name).join(", ");
}

/** Records the admission in the setup repo; when that throws, the device is already in Syncthing, so the shared build is dropped and Activity says so before the error is passed on. */
async function recordAddedDevice(
  dependencies: JoinDependencies,
  recordInSetup: NonNullable<JoinDependencies["recordInSetup"]>,
  request: JoinRequest,
  devices: JoinDevice[],
): Promise<SetupRecordResult> {
  try {
    return await recordInSetup(request.name, request.syncthingDeviceId, request.nodes[0]?.path ?? null);
  } catch (error) {
    dependencies.effects.invalidate();
    dependencies.effects.record(`${request.name} was added to ${instanceNames(devices)} but not recorded in the setup repo: ${error instanceof Error ? error.message : String(error)}`);
    throw error;
  }
}

export async function handleJoin(dependencies: JoinDependencies, addresses: string[], body: unknown): Promise<{ response: JoinResponse; setup: SetupRecordResult | null }> {
  const caller = await admitCaller(dependencies, addresses);
  const request = validateJoinRequest(body);
  const [layout, records] = await Promise.all([dependencies.layout(), dependencies.records.all()]);
  const conflict = conflictingId(request.name, request.syncthingDeviceId, layout, records);
  if (conflict) throw new JoinError(409, `${request.name} is already admitted with device ${conflict}; a reinstalled device is re-admitted from the dashboard`);
  const folders = admittedFolders(layout, request);
  const devices = await shareWithInstances(await dependencies.instances(), request, folders);
  const known = records[request.name];
  const listed = layout?.devices.find((device) => device.name === request.name);
  const isRecordedInSetup = listed?.id === request.syncthingDeviceId && listed.joined;
  let setup = known?.setup ?? null;
  if (dependencies.recordInSetup && (!isRecordedInSetup || !setup?.pushed)) {
    setup = await recordAddedDevice(dependencies, dependencies.recordInSetup, request, devices);
  }
  if (!dependencies.recordInSetup) setup = { committed: false, pushed: false, message: "no setup repo is configured (SETUP_REPO_DIR); the admission is recorded on this host only" };
  await dependencies.records.put({
    name: request.name,
    syncthingDeviceId: request.syncthingDeviceId,
    os: request.os,
    nodes: request.nodes,
    joinedAt: known?.joinedAt ?? dependencies.now().toISOString(),
    tailnetNodeId: caller.nodeId,
    tailnetName: caller.nodeName,
    setup,
  });
  dependencies.effects.invalidate();
  dependencies.effects.record(`${request.name} joined: added to ${instanceNames(devices)}`);
  return { response: { devices, folders }, setup };
}

/** The local record of admitted devices, kept in the status volume beside the setup repo's list. */
export function fileJoinRecords(path: string): JoinRecords {
  const all = async (): Promise<Record<string, JoinedDevice>> => {
    try {
      return (JSON.parse(await readFile(path, "utf8")) as { devices: Record<string, JoinedDevice> }).devices ?? {};
    } catch {
      return {};
    }
  };
  return {
    all,
    async put(device) {
      const devices = { ...(await all()), [device.name]: device };
      await writeFile(`${path}.new`, `${JSON.stringify({ devices }, null, 2)}\n`);
      await rename(`${path}.new`, path);
    },
  };
}
