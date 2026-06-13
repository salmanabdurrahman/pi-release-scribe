/** Small shell-like arg parser for Pi command strings. Supports single/double quotes and backslash escapes. */
export interface ParsedArgs {
  args: string[];
  error?: string;
}

export function parseCommandArgs(input: string): ParsedArgs {
  const args: string[] = [];
  let current = "";
  let quote: "'" | '"' | undefined;
  let escaping = false;

  for (let index = 0; index < input.length; index += 1) {
    const char = input[index] as string;

    if (escaping) {
      current += char;
      escaping = false;
      continue;
    }

    if (char === "\\") {
      escaping = true;
      continue;
    }

    if (quote) {
      if (char === quote) {
        quote = undefined;
      } else {
        current += char;
      }
      continue;
    }

    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }

    if (/\s/u.test(char)) {
      if (current.length > 0) {
        args.push(current);
        current = "";
      }
      continue;
    }

    current += char;
  }

  if (escaping) current += "\\";
  if (quote) return { args, error: `Unclosed ${quote === '"' ? "double" : "single"} quote` };
  if (current.length > 0) args.push(current);
  return { args };
}

export function findUnknownFlags(args: string[], known: ReadonlySet<string>): string[] {
  return args.filter((arg) => arg.startsWith("-") && !known.has(arg));
}
