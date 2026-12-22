export interface DocumentedSource {
  file: string;
  kind?: 'markdown' | 'typescript';
  text: string;
}

export interface DocumentedInvocation {
  file: string;
  line: number;
  text: string;
  command: string | null;
  agentSubcommand: string | null;
  serviceAction: string | null;
  flags: string[];
  pinnedVersion: string | null;
}

export interface ExtractedCommands {
  commands: DocumentedInvocation[];
  pinned: DocumentedInvocation[];
}

export interface CommandUsage {
  flags: Set<string>;
}

export interface ServiceUsage {
  actions: Set<string>;
  flags: Set<string>;
}

export interface AgentSubcommandUsage {
  flags: Set<string>;
  service: ServiceUsage | null;
}

export interface HelpUsage {
  proxy: boolean;
  commands: Map<string, CommandUsage>;
  agent: { subcommands: Map<string, AgentSubcommandUsage> };
}

export interface ValidationResult {
  errors: string[];
  checked: number;
  skippedPinned: number;
}

export const MIN_DOCUMENTED_COMMANDS: number;

export function loadDocumentedSources(repoRoot: string): Promise<DocumentedSource[]>;
export function extractDocumentedCommands(sources: readonly DocumentedSource[]): ExtractedCommands;
export function parseHelpUsage(helpText: string, agentHelpText?: string): HelpUsage;
export function validateDocumentedCommands(
  commands: readonly DocumentedInvocation[],
  usage: HelpUsage,
): ValidationResult;
