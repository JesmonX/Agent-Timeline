export interface ParsedArgs {
  positionals: string[];
  options: Map<string, string | boolean>;
  passthrough: string[];
}

export function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const options = new Map<string, string | boolean>();
  let passthrough: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index]!;
    if (value === "--") {
      passthrough = argv.slice(index + 1);
      break;
    }
    if (!value.startsWith("--")) {
      positionals.push(value);
      continue;
    }
    const equal = value.indexOf("=");
    if (equal >= 0) {
      options.set(value.slice(2, equal), value.slice(equal + 1));
      continue;
    }
    const name = value.slice(2);
    const next = argv[index + 1];
    if (next && !next.startsWith("--")) {
      options.set(name, next);
      index += 1;
    } else {
      options.set(name, true);
    }
  }
  return { positionals, options, passthrough };
}

export function optionString(parsed: ParsedArgs, name: string): string | null {
  const value = parsed.options.get(name);
  return typeof value === "string" ? value : null;
}

export function output(parsed: ParsedArgs, json: unknown, text: string): void {
  console.log(parsed.options.has("json") ? JSON.stringify(json, null, 2) : text);
}
