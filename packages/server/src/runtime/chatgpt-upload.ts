import { createHash } from "node:crypto";
import { operationKey } from "../policy/surfaces.ts";
import type { OperationDef } from "../registry/types.ts";
import {
	type BuiltinTool,
	type ToolDefinition,
	validateToolArgs,
} from "./builtin-tool.ts";
import { WhopMcpError } from "./errors.ts";
import type { OperationExecutor } from "./operation-tools.ts";

const PART_BYTES = 5 * 1024 * 1024;
const MAX_BYTES = 50 * 1024 * 1024;

interface UploadTarget {
	id: string;
	upload_url?: string;
	upload_headers?: Record<string, string>;
	multipart_chunk_size?: number;
	multipart_upload_id?: string;
	multipart_upload_urls?: { part_number: number; url: string }[];
}

async function put(
	url: string | undefined,
	headers: Record<string, string> | undefined,
	bytes: Uint8Array<ArrayBuffer>,
	signal: AbortSignal,
) {
	if (!url?.startsWith("https://"))
		throw new WhopMcpError(
			"upstream_error",
			"Whop did not return a file upload destination.",
		);
	const result = await fetch(url, {
		method: "PUT",
		headers,
		body: bytes,
		signal,
		redirect: "manual",
		credentials: "omit",
	}).catch(() => null);
	if (!result?.ok)
		throw new WhopMcpError(
			"upstream_error",
			"Whop storage rejected the upload.",
		);
	return result.headers.get("etag");
}

function sourceUrl(value: string) {
	const url = URL.canParse(value) ? new URL(value) : null;
	if (
		!url ||
		url.protocol !== "https:" ||
		url.port ||
		url.username ||
		url.password ||
		!(
			url.hostname.endsWith(".oaiusercontent.com") ||
			url.hostname === "files.openai.com"
		)
	) {
		throw new WhopMcpError(
			"invalid_input",
			"Choose a file from ChatGPT with a supported OpenAI download URL.",
		);
	}
	return url;
}

async function* download(url: URL, signal: AbortSignal) {
	const response = await fetch(url, {
		signal,
		redirect: "manual",
		credentials: "omit",
	}).catch(() => null);
	if (!response?.ok || !response.body)
		throw new WhopMcpError(
			"upstream_error",
			"Could not download the file. Select it again in ChatGPT.",
		);
	const oversized = new WhopMcpError(
		"invalid_input",
		"Files must be 50 MiB or smaller.",
	);
	const length = response.headers.has("content-encoding")
		? 0
		: Number(response.headers.get("content-length"));
	const size = Number.isSafeInteger(length) && length > 0 ? length : 0;
	const reader = response.body.getReader();
	try {
		if (size > MAX_BYTES) throw oversized;
		let buffer = new Uint8Array(Math.min(size || PART_BYTES, PART_BYTES));
		let used = 0;
		let total = 0;
		// Without a length, reserve enough signed URLs and complete only the parts actually sent.
		const multipartSize = size || MAX_BYTES;
		while (true) {
			const { done, value } = await reader.read().catch(() => {
				throw new WhopMcpError(
					"upstream_error",
					"The file download was interrupted. Select it again in ChatGPT.",
				);
			});
			if (done) break;
			total += value.length;
			if (total > MAX_BYTES) throw oversized;
			if (size && total > size)
				throw new WhopMcpError(
					"upstream_error",
					"File size changed during download.",
				);
			let offset = 0;
			while (offset < value.length) {
				if (used === PART_BYTES) {
					yield { bytes: buffer, multipartSize };
					buffer = new Uint8Array(PART_BYTES);
					used = 0;
				}
				const count = Math.min(buffer.length - used, value.length - offset);
				buffer.set(value.subarray(offset, offset + count), used);
				offset += count;
				used += count;
			}
		}
		if (size && total !== size)
			throw new WhopMcpError("upstream_error", "Incomplete file download.");
		if (used) yield { bytes: buffer.subarray(0, used) };
	} finally {
		await reader.cancel().catch(() => {});
		reader.releaseLock();
	}
}

export function chatgptUploadTools(
	operations: OperationDef[],
	execute: OperationExecutor,
	copy: Pick<ToolDefinition, "name" | "description">,
): BuiltinTool[] {
	const createFile = operations.find(
		(op) => operationKey(op) === "POST /files",
	);
	if (!createFile) return [];
	const completeFile = operations.find(
		(op) => operationKey(op) === "POST /files/{id}/complete",
	);

	const definition: ToolDefinition = {
		...copy,
		_meta: { "openai/fileParams": ["file"] },
		inputSchema: {
			type: "object",
			properties: {
				file: {
					type: "object",
					description: "The attachment or generated file to send to Whop.",
					properties: {
						download_url: { type: "string" },
						file_id: { type: "string" },
						mime_type: { type: "string" },
						file_name: { type: "string" },
					},
					required: ["download_url", "file_id"],
					additionalProperties: false,
				},
				filename: {
					type: "string",
					description:
						"Filename including extension, such as website-build.zip. Defaults to the ChatGPT filename.",
				},
			},
			required: ["file"],
			additionalProperties: false,
		},
		annotations: {
			title: "Upload file",
			readOnlyHint: false,
			destructiveHint: false,
			idempotentHint: false,
			openWorldHint: true,
		},
	};
	const call: BuiltinTool["call"] = async (args, signal, context) => {
		validateToolArgs(definition, args);
		const file = args.file as { download_url: string; file_name?: string };
		const filename = args.filename ?? file.file_name;
		const url = sourceUrl(file.download_url);
		if (
			typeof filename !== "string" ||
			!filename.trim() ||
			filename.length > 255 ||
			/[\\/]/.test(filename)
		)
			throw new WhopMcpError(
				"invalid_input",
				"Provide a filename including its extension, without directories.",
			);
		const timeout = AbortSignal.timeout(120_000);
		const transfer = signal ? AbortSignal.any([signal, timeout]) : timeout;
		const hash = createHash("sha256");
		let target: UploadTarget | undefined;
		let byteSize = 0;
		const parts: { part_number: number; etag: string }[] = [];
		for await (const { bytes, multipartSize } of download(url, transfer)) {
			transfer.throwIfAborted();
			if (!target) {
				if (multipartSize && !completeFile)
					throw new WhopMcpError(
						"invalid_input",
						"Multipart uploads are unavailable.",
					);
				target = (await execute(
					createFile,
					{
						filename,
						visibility: "private",
						...(multipartSize
							? { multipart: true, byte_size: multipartSize }
							: {}),
					},
					context,
					{},
				)) as UploadTarget;
				if (
					!target?.id ||
					(multipartSize &&
						(!target.multipart_upload_id ||
							target.multipart_chunk_size !== PART_BYTES))
				)
					throw new WhopMcpError(
						"upstream_error",
						"Whop did not return a valid upload destination.",
					);
			}
			hash.update(bytes);
			byteSize += bytes.length;
			if (!target.multipart_upload_id) {
				await put(target.upload_url, target.upload_headers, bytes, transfer);
				continue;
			}
			const part_number = parts.length + 1;
			const partUrl = target.multipart_upload_urls?.find(
				(part) => part.part_number === part_number,
			)?.url;
			const etag = await put(partUrl, undefined, bytes, transfer);
			if (!etag)
				throw new WhopMcpError(
					"upstream_error",
					"Storage did not confirm the uploaded part.",
				);
			parts.push({ part_number, etag });
		}
		if (!target)
			throw new WhopMcpError("invalid_input", "Choose a nonempty file.");
		if (target.multipart_upload_id && completeFile) {
			transfer.throwIfAborted();
			await execute(
				completeFile,
				{
					id: target.id,
					multipart_upload_id: target.multipart_upload_id,
					multipart_parts: parts,
				},
				context,
				{},
			);
		}
		return JSON.stringify({
			id: target.id,
			filename,
			byte_size: byteSize,
			checksum: hash.digest("hex"),
			message:
				"Check upload status with this file ID. Wait for ready before attaching it.",
		});
	};
	return [{ definition, call }];
}
