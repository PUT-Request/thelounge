// Local declaration because filenamify v7 only exposes types through the
// package exports map, which this repo's node10 module resolution does not read.
declare module "filenamify" {
	type Options = {
		replacement?: string | ((substring: string) => string);
	};

	export default function filenamify(input: string, options?: Options): string;
}
