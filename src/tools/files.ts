import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { AppmixerClient } from '../client.js';
import { MAX_RESULT_CHARS, safeHandler, textResult, truncate } from '../format.js';

/** Larger files are described, not downloaded: the model could not use more anyway. */
export const MAX_READ_BYTES = 1024 * 1024;
/** What upload_file accepts in one call, decoded. */
export const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;

const TEXT_EXTENSIONS = /\.(txt|csv|tsv|json|jsonl|ndjson|xml|html?|md|ya?ml|log|ini|conf|sql|js|ts|py|sh)$/i;
const IMAGE_TYPES: Record<string, string> = {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp'
};

function extension(filename: unknown): string {
    return typeof filename === 'string' ? (/\.([^.]+)$/.exec(filename)?.[1] ?? '').toLowerCase() : '';
}

/** The MIME type an uploaded file is stored with, from its name. */
export function contentTypeFor(filename: string): string {
    const ext = extension(filename);
    if (IMAGE_TYPES[ext]) return IMAGE_TYPES[ext];
    if (ext === 'json') return 'application/json';
    if (ext === 'csv') return 'text/csv';
    if (ext === 'pdf') return 'application/pdf';
    return TEXT_EXTENSIONS.test(filename) ? 'text/plain' : 'application/octet-stream';
}

/** Text if it decodes as UTF-8 without replacement characters and has no NUL bytes. */
export function asText(data: Buffer): string | undefined {
    if (data.includes(0)) return undefined;
    const text = data.toString('utf8');
    return text.includes('�') ? undefined : text;
}

/** The fields of a file record worth showing; core nests most of them in `metadata`. */
export function describeFile(file: Record<string, unknown>) {
    const metadata = (file.metadata && typeof file.metadata === 'object' ? file.metadata : {}) as Record<string, unknown>;
    return {
        fileId: file.fileId ?? metadata.fileId,
        filename: file.filename,
        bytes: file.length,
        uploadDate: file.uploadDate,
        // Files a flow writes are temporary unless the component archives them;
        // core removes unarchived files after a while.
        kept: metadata.archived === true,
        flowId: metadata.originFlowId ?? metadata.flowId
    };
}

/**
 * Files in the user's Appmixer file storage: what flows write (exports,
 * attachments) and read (imports). Studio shows them under Files.
 */
export function registerFileTools(server: McpServer, client: AppmixerClient): void {

    // Per context: after switch_context the files are the group user's.
    const ownUserIds = new Map<string, Promise<string | undefined>>();
    // For an admin token core lists every user's files unless told whose.
    const userId = () => {
        const key = client.contextKey;
        let ownUserId = ownUserIds.get(key);
        if (!ownUserId) {
            ownUserId = client.getCurrentUser()
                .then(user => {
                    const id = user.id ?? user._id ?? user.userId;
                    return typeof id === 'string' ? id : undefined;
                })
                .catch(() => {
                    ownUserIds.delete(key);
                    return undefined;
                });
            ownUserIds.set(key, ownUserId);
        }
        return ownUserId;
    };

    server.registerTool('list_files', {
        title: 'List Files',
        description: 'List files in the user\'s Appmixer file storage, newest first: files flows ' +
            'have written and files uploaded for flows to read. The fileId is what file components ' +
            'and read_file take.',
        inputSchema: {
            limit: z.number().int().min(1).max(100).default(20),
            offset: z.number().int().min(0).default(0)
        },
        annotations: { readOnlyHint: true }
    }, safeHandler(async ({ limit, offset }) => {
        const { files, total } = await client.listFiles({ userId: await userId(), limit, offset });
        return textResult({ total, returned: files.length, offset, files: files.map(describeFile) });
    }));

    server.registerTool('read_file', {
        title: 'Read File',
        description: 'Read a file from the user\'s Appmixer file storage. Text files (CSV, JSON, ' +
            'plain text…) come back as text, images as images; other binary files and files over ' +
            '1 MB are described but not returned.',
        inputSchema: {
            file_id: z.string().min(1).describe('The fileId (see list_files).')
        },
        annotations: { readOnlyHint: true }
    }, safeHandler(async ({ file_id }): Promise<CallToolResult> => {
        const file = describeFile(await client.getFileMetadata(file_id));
        if (typeof file.bytes === 'number' && file.bytes > MAX_READ_BYTES) {
            return textResult({ ...file, content: null, note: 'Over 1 MB; not downloaded.' });
        }
        const { data, contentType } = await client.downloadFile(file_id);
        const imageType = IMAGE_TYPES[extension(file.filename)];
        if (imageType || contentType?.startsWith('image/')) {
            return {
                content: [
                    { type: 'text', text: JSON.stringify(file, null, 2) },
                    { type: 'image', data: data.toString('base64'), mimeType: imageType ?? contentType! }
                ]
            };
        }
        const text = asText(data);
        if (text === undefined) {
            return textResult({ ...file, content: null, note: 'Binary file; content not shown.' });
        }
        const header = JSON.stringify(file);
        return textResult(`${header}\n\n${truncate(text, MAX_RESULT_CHARS - header.length - 100)}`);
    }));

    server.registerTool('upload_file', {
        title: 'Upload File',
        description: 'Upload a file to the user\'s Appmixer file storage, e.g. a CSV for a flow to ' +
            'import. Give the content as text, or as base64 for binary files (up to 5 MB). Returns ' +
            'the fileId to configure file components with. The file is kept until deleted.',
        inputSchema: {
            filename: z.string().min(1).max(255).describe('File name including the extension.'),
            content: z.string().optional().describe('The file content as text (UTF-8).'),
            content_base64: z.string().optional().describe('The file content, base64-encoded.')
        },
        annotations: { destructiveHint: false }
    }, safeHandler(async ({ filename, content, content_base64 }) => {
        if ((content === undefined) === (content_base64 === undefined)) {
            throw new Error('Give exactly one of `content` and `content_base64`.');
        }
        const data = content !== undefined
            ? Buffer.from(content, 'utf8')
            : Buffer.from(content_base64 as string, 'base64');
        if (data.length > MAX_UPLOAD_BYTES) {
            throw new Error(`The file is ${data.length} bytes; upload_file takes up to ${MAX_UPLOAD_BYTES}.`);
        }
        const file = await client.uploadFile(filename, data, contentTypeFor(filename));
        return textResult(describeFile(file));
    }));

    server.registerTool('delete_file', {
        title: 'Delete File',
        description: 'Delete a file from the user\'s Appmixer file storage. This cannot be undone, ' +
            'and a flow configured with this fileId will fail to read it. Confirm with the user first.',
        inputSchema: {
            file_id: z.string().min(1).describe('The fileId (see list_files).')
        },
        annotations: { destructiveHint: true }
    }, safeHandler(async ({ file_id }) => {
        await client.deleteFile(file_id);
        return textResult(`File ${file_id} deleted.`);
    }));
}
