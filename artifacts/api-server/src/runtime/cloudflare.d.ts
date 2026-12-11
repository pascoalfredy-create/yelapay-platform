// Minimal typing for the Workers runtime module used by src/worker.ts.
declare module "cloudflare:node" {
  export function handleAsNodeRequest(port: number, request: Request): Promise<Response>;
}
