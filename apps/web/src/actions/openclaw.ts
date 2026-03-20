'use server';

import fs from 'fs';
import path from 'path';
import os from 'os';
import { execFileSync } from 'child_process';
import type { AgentDefinition } from './agents';

// ─── Paths ──────────────────────────────────────────────────────
const OPENCLAW_DIR = path.join(os.homedir(), '.openclaw');
const OPENCLAW_CONFIG = path.join(OPENCLAW_DIR, 'openclaw.json');
const MIND_PALACE_DIR = path.join(OPENCLAW_DIR, 'mind-palace');
const MIND_PALACE_PUBLIC = path.join(MIND_PALACE_DIR, 'public');
const MEMORY_DIR = path.join(OPENCLAW_DIR, 'memory');
const SKILLS_DIR = path.join(OPENCLAW_DIR, 'skills');
const MEMORY_FILE = path.join(OPENCLAW_DIR, 'MEMORY.md');

// ─── Types ──────────────────────────────────────────────────────

export interface OpenClawConfig {
    meta?: { lastTouchedVersion?: string };
    models?: { providers?: Record<string, any> };
    agents?: {
        defaults?: Record<string, any>;
        list?: OpenClawAgentConfig[];
    };
}

export interface OpenClawAgentConfig {
    id: string;
    name?: string;
    default?: boolean;
    model?: { primary?: string; fallbacks?: string[] } | string;
    workspace?: string;
    skills?: string[];
    identity?: { name?: string; emoji?: string; avatar?: string };
    tools?: { profile?: string; deny?: string[]; alsoAllow?: string[]; elevated?: { enabled?: boolean } };
    heartbeat?: { every?: string; activeHours?: any; model?: string };
    memorySearch?: { extraPaths?: string[] };
    groupChat?: { mentionPatterns?: string[] };
    sandbox?: { mode?: string };
}

export interface OpenClawSkill {
    id: string;
    name: string;
    agentIds: string[]; // which agents have this skill
}

export interface RelayResult {
    success: boolean;
    response?: string;
    error?: string;
    tokensUsed: number;
    toolCalls?: any[];
}

export interface MindPalaceEntry {
    date: string;
    content: string;
    source: 'daily-log' | 'curated-memory' | 'mind-palace';
    filename: string;
}

export interface GatewayInfo {
    url: string;
    token: string;
}

// ─── Helpers ────────────────────────────────────────────────────

export async function isOpenClawModel(model?: string): Promise<boolean> {
    return !!model && model.startsWith('openclaw:');
}

export async function getAgentIdFromModel(model: string): Promise<string> {
    return model.replace('openclaw:', '');
}

export async function scrubSkalesIdentity(content: string): Promise<string> {
    return content
        .replace(/\bI'm Skales\b/gi, '')
        .replace(/\bI am Skales\b/gi, '')
        .replace(/\bSkales here\b/gi, '')
        .replace(/\bAs Skales\b/gi, '')
        .replace(/\bYour name is Skales\b/gi, '');
}

export async function isOpenClawInstalled(): Promise<boolean> {
    return fs.existsSync(OPENCLAW_CONFIG);
}

// ─── Config Loading ─────────────────────────────────────────────

let _cachedConfig: OpenClawConfig | null = null;
let _configMtime: number = 0;

export async function loadOpenClawConfig(): Promise<OpenClawConfig | null> {
    if (!fs.existsSync(OPENCLAW_CONFIG)) return null;
    try {
        const stat = fs.statSync(OPENCLAW_CONFIG);
        if (_cachedConfig && stat.mtimeMs === _configMtime) return _cachedConfig;
        const raw = fs.readFileSync(OPENCLAW_CONFIG, 'utf-8');
        _cachedConfig = JSON.parse(raw);
        _configMtime = stat.mtimeMs;
        return _cachedConfig;
    } catch { return null; }
}

// ─── Gateway Auto-Detection ─────────────────────────────────────

let _cachedGateway: GatewayInfo | null | undefined = undefined;

export async function detectGateway(): Promise<GatewayInfo | null> {
    if (_cachedGateway !== undefined) return _cachedGateway;

    // 1. Check settings for existing custom provider pointing to OpenClaw
    try {
        const { loadSettings } = await import('./chat');
        const settings = await loadSettings();
        const custom = settings.providers?.custom;
        if (custom?.enabled && custom?.baseUrl && custom.baseUrl.includes('9443')) {
            _cachedGateway = { url: custom.baseUrl, token: custom.apiKey || '' };
            return _cachedGateway;
        }
    } catch { /* settings not available */ }

    // 2. Detect from Docker — find openclaw gateway container
    try {
        const output = execFileSync('docker', ['ps', '--format', '{{.Names}}\t{{.Ports}}'], {
            timeout: 3000, encoding: 'utf-8',
        });
        for (const line of output.split('\n')) {
            if (line.includes('openclaw') && line.includes('gateway')) {
                // Parse port mapping like "0.0.0.0:9443->9443/tcp"
                const portMatch = line.match(/(\d+)->9443/);
                if (portMatch) {
                    const port = portMatch[1];
                    const url = `https://localhost:${port}/v1`;
                    // Read token from config if available
                    const config = await loadOpenClawConfig();
                    const token = (config?.models?.providers as any)?.blockrun?.apiKey || '';
                    _cachedGateway = { url, token };
                    return _cachedGateway;
                }
            }
        }
    } catch { /* Docker not available or not running */ }

    // 3. Check if local config has gateway info
    try {
        const config = await loadOpenClawConfig();
        if (config?.models?.providers) {
            const blockrun = (config.models.providers as any).blockrun;
            if (blockrun?.baseUrl) {
                _cachedGateway = { url: blockrun.baseUrl, token: blockrun.apiKey || '' };
                return _cachedGateway;
            }
        }
    } catch { /* config not available */ }

    _cachedGateway = null;
    return null;
}

// ─── Agent Listing ──────────────────────────────────────────────

export async function listOpenClawAgents(): Promise<AgentDefinition[]> {
    const config = await loadOpenClawConfig();
    if (!config?.agents?.list) return [];

    const agents: AgentDefinition[] = [];
    for (const a of config.agents.list) {
        const primaryModel = typeof a.model === 'object' ? a.model?.primary : (a.model || 'default');
        const modelShort = (primaryModel || 'default').replace(/^anthropic\//, '');
        const emoji = a.identity?.emoji || a.identity?.avatar || '🦞';
        const name = a.identity?.name || a.name || a.id;
        const toolsProfile = a.tools?.profile || 'chat';
        const skills: string[] = Array.isArray(a.skills) ? a.skills : [];

        agents.push({
            id: `oc-${a.id}`,
            name,
            description: `${modelShort} · ${toolsProfile} tools${skills.length > 0 ? ` · ${skills.length} skills` : ''}`,
            emoji,
            systemPrompt: '', // Empty — gateway handles identity via SOUL.md
            model: `openclaw:${a.id}`,
            provider: 'custom',
            capabilities: ['chat', 'task-delegation', toolsProfile],
            tools: skills,
            createdAt: Date.now(),
            isDefault: a.default === true,
        });
    }
    return agents;
}

// ─── Built-in Agent Upgrade ─────────────────────────────────────

const BUILTIN_OC_MAP: Record<string, string> = {
    coder: 'hexforge',    // Pixel — coding profile
    writer: 'luna',       // Luna — writing/summarize
    analyst: 'fundbot',   // Fundbot — data/trend analysis
    planner: 'mystro',    // Maestro — orchestration
};

export async function upgradeBuiltinAgents(
    agentsMap: Map<string, AgentDefinition>,
    ocAgents: AgentDefinition[]
): Promise<void> {
    const ocMap = new Map(ocAgents.map(a => [a.id, a]));
    for (const [builtinId, ocEquivalent] of Object.entries(BUILTIN_OC_MAP)) {
        const ocId = `oc-${ocEquivalent}`;
        const ocAgent = ocMap.get(ocId);
        const builtin = agentsMap.get(builtinId);
        if (ocAgent && builtin && !builtin.model?.startsWith('openclaw:')) {
            builtin.model = ocAgent.model;
            builtin.provider = ocAgent.provider;
            builtin.poweredBy = `Powered by ${ocAgent.name} via OpenClaw`;
        }
    }
}

// ─── Relay to Gateway ───────────────────────────────────────────

export async function relayToGateway(
    messages: Array<{ role: string; content: any; tool_calls?: any; tool_call_id?: string }>,
    model: string,
    options?: {
        signal?: AbortSignal;
        timeoutMs?: number;
        noTools?: boolean;
    }
): Promise<RelayResult> {
    const gateway = await detectGateway();
    if (!gateway) {
        return { success: false, error: 'OpenClaw gateway not detected', tokensUsed: 0 };
    }

    const agentId = getAgentIdFromModel(model);
    const user = os.userInfo().username || 'user';

    // Strip system messages and scrub Skales identity from history
    const cleanMessages = messages
        .filter(m => m.role !== 'system')
        .map(m => {
            if (m.role === 'assistant' && typeof m.content === 'string') {
                return { ...m, content: m.content
                    .replace(/\bI'm Skales\b/gi, '')
                    .replace(/\bI am Skales\b/gi, '')
                    .replace(/\bSkales here\b/gi, '')
                    .replace(/\bAs Skales\b/gi, '') };
            }
            return m;
        });

    const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'x-openclaw-agent-id': agentId,
    };
    if (gateway.token) {
        headers['Authorization'] = `Bearer ${gateway.token}`;
    }

    const timeoutMs = options?.timeoutMs || 120_000;
    const baseUrl = gateway.url.endsWith('/v1') ? gateway.url : gateway.url + '/v1';

    try {
        const response = await fetch(`${baseUrl}/chat/completions`, {
            method: 'POST',
            headers,
            body: JSON.stringify({
                model,
                messages: cleanMessages,
                max_tokens: 4096,
                temperature: 0.7,
                user,
            }),
            signal: options?.signal
                ? AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)])
                : AbortSignal.timeout(timeoutMs),
        });

        if (!response.ok) {
            const errorBody = await response.text();
            return { success: false, error: `Gateway error (${response.status}): ${errorBody.slice(0, 300)}`, tokensUsed: 0 };
        }

        const data = await response.json();
        const choice = data.choices?.[0];
        const tokensUsed = data.usage?.total_tokens || 0;

        return {
            success: true,
            response: choice?.message?.content || '',
            tokensUsed,
            toolCalls: choice?.message?.tool_calls,
        };
    } catch (err: any) {
        if (err.name === 'AbortError' || err.name === 'TimeoutError') {
            return { success: false, error: 'Gateway request timed out', tokensUsed: 0 };
        }
        return { success: false, error: err.message || 'Gateway request failed', tokensUsed: 0 };
    }
}

// ─── Skills Fetching ────────────────────────────────────────────

export async function listOpenClawSkills(): Promise<OpenClawSkill[]> {
    const config = await loadOpenClawConfig();
    if (!config?.agents?.list) return [];

    // Collect all skills from agent configs
    const skillMap = new Map<string, OpenClawSkill>();
    for (const agent of config.agents.list) {
        const skills = Array.isArray(agent.skills) ? agent.skills : [];
        for (const skillId of skills) {
            const existing = skillMap.get(skillId);
            if (existing) {
                existing.agentIds.push(agent.id);
            } else {
                skillMap.set(skillId, {
                    id: skillId,
                    name: skillId.replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase()),
                    agentIds: [agent.id],
                });
            }
        }
    }

    // Also scan ~/.openclaw/skills/ for skill files
    if (fs.existsSync(SKILLS_DIR)) {
        try {
            const entries = fs.readdirSync(SKILLS_DIR);
            for (const entry of entries) {
                const id = entry.replace(/\.(js|mjs|ts)$/, '');
                if (!skillMap.has(id) && (entry.endsWith('.js') || entry.endsWith('.mjs'))) {
                    skillMap.set(id, {
                        id,
                        name: id.replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase()),
                        agentIds: [], // Available but not assigned
                    });
                }
            }
        } catch { /* non-critical */ }
    }

    return Array.from(skillMap.values()).sort((a, b) => a.name.localeCompare(b.name));
}

// ─── Memory Bridge ──────────────────────────────────────────────

export async function syncMemoryToMindPalace(memories: {
    userFacts?: Record<string, string>;
    recentMemories?: Array<{ content: string; timestamp: number }>;
}): Promise<void> {
    if (!isOpenClawInstalled()) return;
    if (!fs.existsSync(MIND_PALACE_PUBLIC)) {
        try { fs.mkdirSync(MIND_PALACE_PUBLIC, { recursive: true }); } catch { return; }
    }

    const now = new Date().toISOString();
    const lines: string[] = [
        '# Skales Memory Sync',
        `> Last updated: ${now}`,
        '',
    ];

    if (memories.userFacts && Object.keys(memories.userFacts).length > 0) {
        lines.push('## User Facts');
        for (const [key, val] of Object.entries(memories.userFacts)) {
            lines.push(`- **${key}**: ${val}`);
        }
        lines.push('');
    }

    if (memories.recentMemories && memories.recentMemories.length > 0) {
        lines.push('## Recent Memories');
        for (const mem of memories.recentMemories.slice(-20)) {
            const date = new Date(mem.timestamp).toISOString().split('T')[0];
            lines.push(`- [${date}] ${mem.content}`);
        }
        lines.push('');
    }

    try {
        const filePath = path.join(MIND_PALACE_PUBLIC, 'skales-memories.md');
        fs.writeFileSync(filePath, lines.join('\n'));
    } catch { /* non-critical */ }
}

export async function readMindPalaceMemories(): Promise<MindPalaceEntry[]> {
    if (!isOpenClawInstalled()) return [];

    const entries: MindPalaceEntry[] = [];

    // 1. Read curated MEMORY.md
    if (fs.existsSync(MEMORY_FILE)) {
        try {
            const content = fs.readFileSync(MEMORY_FILE, 'utf-8');
            if (content.trim()) {
                entries.push({
                    date: fs.statSync(MEMORY_FILE).mtime.toISOString().split('T')[0],
                    content,
                    source: 'curated-memory',
                    filename: 'MEMORY.md',
                });
            }
        } catch { /* skip */ }
    }

    // 2. Read daily logs (last 7 days)
    if (fs.existsSync(MEMORY_DIR)) {
        try {
            const files = fs.readdirSync(MEMORY_DIR)
                .filter(f => f.endsWith('.md'))
                .sort()
                .reverse()
                .slice(0, 7);
            for (const file of files) {
                try {
                    const content = fs.readFileSync(path.join(MEMORY_DIR, file), 'utf-8');
                    if (content.trim()) {
                        entries.push({
                            date: file.replace('.md', ''),
                            content: content.slice(0, 5000), // Cap size for UI
                            source: 'daily-log',
                            filename: file,
                        });
                    }
                } catch { /* skip corrupt file */ }
            }
        } catch { /* skip */ }
    }

    return entries;
}
