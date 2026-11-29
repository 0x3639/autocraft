// Infra classes by layer (design 3.5): the layer that raised a failure says what it is, never the message text. T1.7.
import type { InfraLayer } from "../task/contract.ts";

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
  return error instanceof InfraError ? error.layer : null;
}

/** A layer's health check: true when the layer works now. */
export type LayerProbe = () => Promise<boolean>;
const probes = new Map<InfraLayer, LayerProbe>();

/** Installed at start-up by the code that can check a layer (the database, the cluster API, GitHub). */
export function registerLayerProbe(layer: InfraLayer, probe: LayerProbe): void {
  probes.set(layer, probe);
}

/** The layers that have a health check. */
export const probedLayers = (): InfraLayer[] => [...probes.keys()];

/**
 * Whether a layer's health check passes now: the end of an infra wait. A layer with no probe passes: its wait ends by the
 * hourly re-check (and, for the workspace, a ready workspace), which tries the work again.
 */
export async function layerHealthy(layer: InfraLayer): Promise<boolean> {
  const probe = probes.get(layer);
  if (!probe) return true;
  try {
    return await probe();
  } catch {
    return false;
  }
}
