// Infra classes by layer (design 3.5): the layer that raised a failure says what it is, never the message text. T1.7.
import type { InfraLayer } from "../task/contract.ts";
import { notBuilt } from "../item/not-built.ts";

/** An error raised by one of AutoCraft's layers, carrying that layer. Layers throw it; nothing parses messages. */
export class InfraError extends Error {
  readonly layer: InfraLayer;
  constructor(layer: InfraLayer, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "InfraError";
    this.layer = layer;
  }
}

/** The layer of a failure, or null for a work failure. */
export function infraLayerOf(error: unknown): InfraLayer | null {
  return error instanceof InfraError ? error.layer : notBuilt("infraLayerOf for errors that are not InfraError");
}

/** Whether a layer's health check passes now: the end of an infra wait. */
export async function layerHealthy(layer: InfraLayer): Promise<boolean> {
  return notBuilt("layerHealthy");
}
