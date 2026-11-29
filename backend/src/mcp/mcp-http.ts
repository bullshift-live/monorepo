import { BadRequestException } from "@nestjs/common";
import { lookup } from "node:dns";
import { isIP } from "node:net";
import ipaddr from "ipaddr.js";
import { Agent } from "undici";

const globalIpv6Prefix = ipaddr.IPv6.parse("2000::");

function publicAddress(address: string): boolean {
  // Resolvers can represent an IPv4 answer as an IPv4-mapped IPv6 address.
  const ip = ipaddr.process(address);
  if (ip.range() !== "unicast") return false;
  if (ip instanceof ipaddr.IPv6) return ip.match(globalIpv6Prefix, 3);
  return ip.toString() !== "168.63.129.16";
}

const dispatcher = new Agent({
  connect: {
    rejectUnauthorized: true,
    lookup(hostname, options, callback) {
      // Return only the addresses checked here, directly to the TLS connector.
      lookup(hostname, { all: true }, (error, addresses) => {
        if (error) return callback(error, "", 0);
        if (!addresses.length || addresses.some(({ address }) => !publicAddress(address))) {
          return callback(Object.assign(new Error("MCP DNS resolved to a non-public address"), { code: "MCP_PRIVATE_ADDRESS" }), "", 0);
        }
        const matching = addresses.filter(({ family }) => !options.family || options.family === family);
        if (!matching.length) return callback(Object.assign(new Error("No matching address family"), { code: "ENOTFOUND" }), "", 0);
        if (options.all) return callback(null, matching);
        callback(null, matching[0].address, matching[0].family);
      });
    },
    timeout: 5_000,
  },
});

export function mcpHttpsUrl(value: string, allowQuery = false): URL {
  let url: URL;
  try { url = new URL(value); }
  catch { throw new BadRequestException("Invalid MCP URL"); }
  if (url.protocol !== "https:" || url.username || url.password || url.hash || url.port || (!allowQuery && url.search)) {
    throw new BadRequestException("MCP requires a public HTTPS URL without credentials or fragment");
  }
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || (isIP(host) && !publicAddress(host))) {
    throw new BadRequestException("MCP endpoint cannot point to a non-public address");
  }
  return url;
}

export async function mcpFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  mcpHttpsUrl(input instanceof Request ? input.url : String(input), true);
  const options = { ...init, dispatcher, redirect: "error" as const };
  return fetch(input, options);
}

export function limitMcpResponse(response: Response, budget: { remaining: number }): Response {
  if (!response.body) return response;
  const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      budget.remaining -= chunk.byteLength;
      if (budget.remaining < 0) throw new Error("MCP response budget exceeded");
      controller.enqueue(chunk);
    },
  }));
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}
