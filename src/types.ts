export type Network = "open" | "restricted";
export interface Project { kits: string[]; network: Network; allow: string[] }
