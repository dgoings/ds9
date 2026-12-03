import { Ds9Error } from "../errors.ts";

const BASE = "https://api.tailscale.com";
const TAG = "tag:sbx";
const TOKEN_MARGIN_MS = 60_000;
const REQUEST_LIMIT_MS = 30_000;
const KEY_SHAPE = /tskey-[A-Za-z0-9_-]+/g;

export interface TailscaleCredentials { id: string; secret: string }
export interface TailnetNode { id: string; hostname: string; name: string }
// id: what deleteKey takes. Missing only when the answer had none.
export interface MintedKey { key: string; id?: string }

interface Device { id?: unknown; hostname?: unknown; name?: unknown; tags?: unknown }

export class TailscaleApi {
  private readonly credentials: () => Promise<TailscaleCredentials>;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private known: TailscaleCredentials | undefined;
  private token: string | undefined;
  private tokenExpiresAt = 0;

  constructor(credentials: () => Promise<TailscaleCredentials>, fetchFn: typeof fetch = fetch, now: () => number = Date.now) {
    this.credentials = credentials;
    this.fetchFn = fetchFn;
    this.now = now;
  }

  // One use, good for 10 minutes, already approved, tagged tag:sbx.
  async mintKey(): Promise<MintedKey> {
    const path = "/api/v2/tailnet/-/keys";
    const body = { capabilities: { devices: { create: { reusable: false, ephemeral: false, preauthorized: true, tags: [TAG] } } }, expirySeconds: 600 };
    const answer = await this.call("POST", path, { body: JSON.stringify(body), type: "application/json" }, [200]);
    const parsed = await this.json(answer, "POST", path);
    const key = parsed["key"];
    const id = parsed["id"];
    if (typeof key !== "string" || key === "") throw this.fail(`POST ${path} answered ${answer.status} with no key`);
    return typeof id === "string" && id !== "" ? { key, id } : { key };
  }

  // Deletes a key, used or not. One already gone counts as deleted.
  async deleteKey(id: string): Promise<void> {
    await this.call("DELETE", `/api/v2/tailnet/-/keys/${encodeURIComponent(id)}`, undefined, [200, 204, 404]);
  }

  // The tag:sbx devices whose hostname is this host, in any case. The name is not matched: a second node of the host gets a
  // numbered name and keeps its hostname, while a sandbox named <host>-2 has a hostname of its own.
  async nodes(host: string): Promise<TailnetNode[]> {
    const path = "/api/v2/tailnet/-/devices";
    const answer = await this.call("GET", path, undefined, [200]);
    const devices = (await this.json(answer, "GET", path))["devices"];
    const wanted = host.toLowerCase();
    const found: TailnetNode[] = [];
    for (const device of Array.isArray(devices) ? devices as Device[] : []) {
      if (!Array.isArray(device.tags) || !device.tags.includes(TAG)) continue;
      if (typeof device.id !== "string" || typeof device.hostname !== "string") continue;
      const name = typeof device.name === "string" ? device.name.replace(/\.$/, "") : "";
      if (device.hostname.toLowerCase() === wanted) found.push({ id: device.id, hostname: device.hostname, name });
    }
    return found;
  }

  // Deletes each of them; the ids it deleted.
  async free(host: string): Promise<string[]> {
    const ids: string[] = [];
    for (const node of await this.nodes(host)) {
      await this.call("DELETE", `/api/v2/device/${encodeURIComponent(node.id)}`, undefined, [200, 202, 204, 404]);
      ids.push(node.id);
    }
    return ids;
  }

  private async accessToken(): Promise<string> {
    if (this.token !== undefined && this.now() < this.tokenExpiresAt) return this.token;
    this.known ??= await this.credentials();
    const { id, secret } = this.known;
    const path = "/api/v2/oauth/token";
    const form = new URLSearchParams({ client_id: id, client_secret: secret }).toString();
    const answer = await this.send("POST", path, { body: form, type: "application/x-www-form-urlencoded" });
    if (answer.status !== 200) throw this.fail(`POST ${path} answered ${answer.status}`);
    const parsed = await this.json(answer, "POST", path);
    const token = parsed["access_token"];
    const expiresIn = parsed["expires_in"];
    if (typeof token !== "string" || token === "" || typeof expiresIn !== "number") throw this.fail(`POST ${path} answered ${answer.status} with no access token`);
    this.token = token;
    this.tokenExpiresAt = this.now() + expiresIn * 1000 - TOKEN_MARGIN_MS;
    return token;
  }

  private async call(method: string, path: string, payload: { body: string; type: string } | undefined, ok: number[]): Promise<Response> {
    const token = await this.accessToken();
    const answer = await this.send(method, path, payload, token);
    if (!ok.includes(answer.status)) throw this.fail(`${method} ${path} answered ${answer.status}`);
    return answer;
  }

  private async send(method: string, path: string, payload: { body: string; type: string } | undefined, token?: string): Promise<Response> {
    const headers: Record<string, string> = {};
    if (token !== undefined) headers["Authorization"] = `Bearer ${token}`;
    if (payload !== undefined) headers["Content-Type"] = payload.type;
    const init: RequestInit = { method, headers, signal: AbortSignal.timeout(REQUEST_LIMIT_MS) };
    if (payload !== undefined) init.body = payload.body;
    try {
      return await this.fetchFn(`${BASE}${path}`, init);
    } catch (e) {
      throw this.fail(`${method} ${path} failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // A success whose body is not a JSON object is reported without repeating it.
  private async json(answer: Response, method: string, path: string): Promise<Record<string, unknown>> {
    let parsed: unknown;
    try { parsed = JSON.parse(await answer.text()); } catch { parsed = undefined; }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw this.fail(`${method} ${path} answered ${answer.status} with no JSON object`);
    return parsed as Record<string, unknown>;
  }

  private fail(message: string): Ds9Error {
    let text = message;
    for (const secret of [this.known?.secret, this.token]) if (secret !== undefined && secret !== "") text = text.split(secret).join("<redacted>");
    return new Ds9Error("tailnet", text.replace(KEY_SHAPE, "<redacted>"));
  }
}
