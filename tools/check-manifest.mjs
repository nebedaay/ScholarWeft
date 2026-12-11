#!/usr/bin/env node
/**
 * Validate manifest.json against the fields the Obsidian community directory
 * requires, so a typo is caught here instead of by the reviewer. Run as part of
 * `npm run check:obsidian` (and therefore every `npm run build`).
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (file) => JSON.parse(readFileSync(join(root, file), 'utf8'));

let manifest;
let pkg;
try {
	manifest = readJson('manifest.json');
	pkg = readJson('package.json');
} catch (error) {
	console.error(`check-manifest: cannot read manifest.json/package.json: ${error.message}`);
	process.exit(1);
}

const errors = [];
const isString = (key) => typeof manifest[key] === 'string';

for (const key of [
	'id',
	'name',
	'version',
	'minAppVersion',
	'description',
	'author',
	'authorUrl',
	'isDesktopOnly',
]) {
	if (manifest[key] === undefined || manifest[key] === null || manifest[key] === '') {
		errors.push(`missing required field: ${key}`);
	}
}

if (isString('id') && !/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(manifest.id)) {
	errors.push(`id must be lowercase words separated by hyphens (got ${JSON.stringify(manifest.id)})`);
}
if (isString('id') && typeof pkg.name === 'string' && manifest.id !== pkg.name) {
	errors.push(`id (${manifest.id}) must equal package.json name (${pkg.name})`);
}
if (isString('version') && !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(manifest.version)) {
	errors.push(`version must be x.y.z or x.y.z-prerelease (got ${JSON.stringify(manifest.version)})`);
}
if (isString('minAppVersion') && !/^\d+\.\d+\.\d+$/.test(manifest.minAppVersion)) {
	errors.push(`minAppVersion must be x.y.z (got ${JSON.stringify(manifest.minAppVersion)})`);
}
if (isString('name') && /^\s|\s$/.test(manifest.name)) {
	errors.push('name has leading or trailing whitespace');
}
if (isString('description') && manifest.description.length > 250) {
	errors.push(`description is ${manifest.description.length} characters (max 250)`);
}
if (typeof manifest.isDesktopOnly !== 'boolean') {
	errors.push('isDesktopOnly must be true or false');
}
if (isString('authorUrl') && !/^https?:\/\//.test(manifest.authorUrl)) {
	errors.push('authorUrl must be an http(s) URL');
}

if (errors.length) {
	console.error('check-manifest: manifest.json failed validation:');
	for (const error of errors) console.error(`  - ${error}`);
	process.exit(1);
}
console.log(
	`check-manifest: ok (${manifest.id} ${manifest.version}, min app ${manifest.minAppVersion})`,
);
