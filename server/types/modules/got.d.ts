// Local declaration because got v12+ only exposes types through the package
// exports map, which this repo's node10 module resolution does not read.
// Mirrors the small surface the server uses.
declare module "got" {
	import type {Readable} from "stream";

	export type Response<T> = {
		statusCode: number;
		body: T;
		headers: Record<string, string>;
	};

	export type GotStream = Readable & {
		destroy(error?: Error): void;
		on(event: "response", listener: (response: Response<unknown>) => void): GotStream;
		on(event: "data", listener: (data: Buffer) => void): GotStream;
		on(event: "error", listener: (error: Error) => void): GotStream;
		on(event: "close", listener: () => void): GotStream;
	};

	export type GotOptions = {
		retry?: {limit: number};
		timeout?: {request?: number};
		headers?: Record<string, string>;
		localAddress?: string;
	};

	export type Got = {
		(url: string, options?: GotOptions): Promise<Response<string>>;
		stream(url: string, options?: GotOptions): GotStream;
	};

	const got: Got;
	export default got;
}
