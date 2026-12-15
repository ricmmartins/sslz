// A small evaluator for the ARM template expressions Bicep compiles to, for template tests only (D9).
//
// It evaluates the functions the networking module's remote-network rules use. Anything it can't evaluate (another
// function, a parameter with no value, a variable the caller keeps symbolic) stays symbolic, rendered back as the
// expression text. Arrays and objects built from symbolic parts therefore come out the way a literal in the compiled
// template would hold them: an expression string such as "[variables('subnets').aks.addressPrefix]".

import { isDeepStrictEqual } from "node:util";

export class Symbolic {
  constructor(text) {
    this.text = text;
  }
}

// --- Parsing -----------------------------------------------------------------

export function parseExpression(text) {
  let index = 0;
  const peek = () => text[index];
  const skip = () => {
    while (text[index] === " ") index += 1;
  };
  const expect = (character) => {
    skip();
    if (text[index] !== character) throw new Error(`Expected ${character} at ${index} in ${text}`);
    index += 1;
  };
  function primary() {
    skip();
    if (peek() === "'") {
      let value = "";
      index += 1;
      for (;;) {
        if (index >= text.length) throw new Error(`Unterminated string in ${text}`);
        if (text[index] === "'") {
          if (text[index + 1] === "'") {
            value += "'";
            index += 2;
            continue;
          }
          index += 1;
          break;
        }
        value += text[index];
        index += 1;
      }
      return { type: "string", value };
    }
    const number = /^-?\d+/.exec(text.slice(index));
    if (number) {
      index += number[0].length;
      return { type: "number", value: Number(number[0]) };
    }
    const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(text.slice(index));
    if (!name) throw new Error(`Unexpected ${peek()} at ${index} in ${text}`);
    index += name[0].length;
    expect("(");
    const args = [];
    skip();
    if (peek() !== ")") {
      for (;;) {
        args.push(expression());
        skip();
        if (peek() === ",") {
          index += 1;
          continue;
        }
        break;
      }
    }
    expect(")");
    return { type: "call", name: name[0], args };
  }
  function expression() {
    let node = primary();
    for (;;) {
      skip();
      if (peek() === ".") {
        index += 1;
        const name = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(text.slice(index));
        index += name[0].length;
        node = { type: "property", object: node, name: name[0] };
      } else if (peek() === "[") {
        index += 1;
        const key = expression();
        expect("]");
        node = { type: "index", object: node, key };
      } else {
        return node;
      }
    }
  }
  const node = expression();
  skip();
  if (index !== text.length) throw new Error(`Trailing text at ${index} in ${text}`);
  return node;
}

export function render(node) {
  switch (node.type) {
    case "string":
      return `'${node.value.replaceAll("'", "''")}'`;
    case "number":
      return String(node.value);
    case "call":
      return `${node.name}(${node.args.map(render).join(", ")})`;
    case "property":
      return `${render(node.object)}.${node.name}`;
    case "index":
      return `${render(node.object)}[${render(node.key)}]`;
    default:
      throw new Error(`Unknown node ${node.type}`);
  }
}

// --- Evaluation ----------------------------------------------------------------

function ipv4(text) {
  return text.split(".").reduce((value, octet) => value * 256 + Number(octet), 0);
}
function dotted(value) {
  return [24, 16, 8, 0].map((shift) => Math.floor(value / 2 ** shift) % 256).join(".");
}
function parseCidr(cidr) {
  const match = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/.exec(cidr);
  if (!match) throw new Error(`parseCidr: ${cidr} is not an IPv4 CIDR`);
  const prefix = Number(match[2]);
  const size = 2 ** (32 - prefix);
  const network = Math.floor(ipv4(match[1]) / size) * size;
  return {
    network: dotted(network),
    netmask: dotted(2 ** 32 - size),
    broadcast: dotted(network + size - 1),
    firstUsable: dotted(prefix >= 31 ? network : network + 1),
    lastUsable: dotted(prefix >= 31 ? network + size - 1 : network + size - 2),
    cidr: prefix,
  };
}

const isSymbolic = (value) => value instanceof Symbolic;

// scope: { parameters: {name: value}, variables: template.variables, evaluateVariable(name) -> boolean,
//          lambdas: {name: value}, copyIndexes: {name: value} }
export function evaluate(node, scope) {
  const whole = () => new Symbolic(render(node));
  const recur = (child, extra = {}) => evaluate(child, { ...scope, ...extra });
  if (node.type === "string" || node.type === "number") return node.value;
  if (node.type === "property") {
    const object = recur(node.object);
    return isSymbolic(object) ? whole() : object?.[node.name];
  }
  if (node.type === "index") {
    const object = recur(node.object);
    const key = recur(node.key);
    return isSymbolic(object) || isSymbolic(key) ? whole() : object?.[key];
  }
  const { name, args } = node;
  const values = () => args.map((arg) => recur(arg));
  const known = (items) => !items.some(isSymbolic);
  switch (name) {
    case "if": {
      const condition = recur(args[0]);
      if (isSymbolic(condition)) return whole();
      return recur(condition ? args[1] : args[2]);
    }
    case "fail":
      throw new Error(`fail(): ${values()[0]}`);
    case "true":
      return true;
    case "false":
      return false;
    case "null":
      return null;
    case "parameters": {
      const parameter = recur(args[0]);
      return Object.hasOwn(scope.parameters, parameter) ? structuredClone(scope.parameters[parameter]) : whole();
    }
    case "variables": {
      const variable = recur(args[0]);
      if (!scope.evaluateVariable(variable)) return whole();
      const copy = (scope.variables.copy ?? []).find((entry) => entry.name === variable);
      if (copy) {
        const count = evaluateString(copy.count, scope);
        if (isSymbolic(count)) return whole();
        return Array.from({ length: count }, (_, position) =>
          evaluateValue(copy.input, { ...scope, copyIndexes: { ...scope.copyIndexes, [variable]: position } }),
        );
      }
      if (!Object.hasOwn(scope.variables, variable)) throw new Error(`Unknown variable ${variable}`);
      return evaluateValue(scope.variables[variable], scope);
    }
    case "copyIndex": {
      const loop = args.length ? recur(args[0]) : Object.keys(scope.copyIndexes ?? {})[0];
      return scope.copyIndexes[loop];
    }
    case "lambda": {
      const names = args.slice(0, -1).map((arg) => recur(arg));
      const body = args.at(-1);
      return { lambda: true, call: (...items) => recur(body, { lambdas: { ...scope.lambdas, ...Object.fromEntries(names.map((n, i) => [n, items[i]])) } }) };
    }
    case "lambdaVariables":
      return scope.lambdas[recur(args[0])];
    default:
      break;
  }
  const items = values();
  if (!known(items)) {
    // concat(x, [], []) with one symbolic part is that part.
    if (name === "concat") {
      const rest = items.filter((item) => !isSymbolic(item));
      const symbolic = items.filter(isSymbolic);
      if (symbolic.length === 1 && rest.every((item) => Array.isArray(item) && item.length === 0)) return symbolic[0];
    }
    if (name === "createArray") return items;
    if (name === "createObject") return Object.fromEntries(Array.from({ length: items.length / 2 }, (_, i) => [items[2 * i], items[2 * i + 1]]));
    return whole();
  }
  switch (name) {
    case "createArray":
      return items;
    case "createObject":
      return Object.fromEntries(Array.from({ length: items.length / 2 }, (_, i) => [items[2 * i], items[2 * i + 1]]));
    case "concat":
      return items.every(Array.isArray) ? items.flat(1) : items.join("");
    case "not":
      return !items[0];
    case "and":
      return items.every(Boolean);
    case "or":
      return items.some(Boolean);
    case "equals":
      return isDeepStrictEqual(items[0], items[1]);
    case "greater":
      return items[0] > items[1];
    case "greaterOrEquals":
      return items[0] >= items[1];
    case "less":
      return items[0] < items[1];
    case "lessOrEquals":
      return items[0] <= items[1];
    case "empty":
      return items[0] == null || (typeof items[0] === "object" ? Object.keys(items[0]).length === 0 : items[0].length === 0);
    case "length":
      return typeof items[0] === "object" && !Array.isArray(items[0]) ? Object.keys(items[0]).length : items[0].length;
    case "contains":
      return typeof items[0] === "string"
        ? items[0].includes(items[1])
        : Array.isArray(items[0])
          ? items[0].some((item) => isDeepStrictEqual(item, items[1]))
          : Object.hasOwn(items[0], items[1]);
    case "add":
      return items[0] + items[1];
    case "string":
      return typeof items[0] === "string" ? items[0] : JSON.stringify(items[0]);
    case "format":
      return items[0].replace(/\{(\d+)\}/g, (_, position) => String(items[Number(position) + 1]));
    case "range":
      return Array.from({ length: items[1] }, (_, i) => items[0] + i);
    case "union":
      return Array.isArray(items[0])
        ? items.flat(1).filter((item, position, all) => all.findIndex((other) => isDeepStrictEqual(other, item)) === position)
        : Object.assign({}, ...items);
    case "intersection":
      return items[0].filter((item) => items.slice(1).every((other) => other.some((value) => isDeepStrictEqual(value, item))));
    case "filter":
      return items[0].filter((item) => items[1].call(item));
    case "map":
      return items[0].map((item) => items[1].call(item));
    case "sort":
      return [...items[0]].sort((left, right) => (items[1].call(left, right) ? -1 : items[1].call(right, left) ? 1 : 0));
    case "parseCidr":
      return parseCidr(items[0]);
    default:
      return whole();
  }
}

// A template string: "[expr]" is an expression ("[[" escapes a literal "["); anything else is a literal.
export function evaluateString(text, scope) {
  if (typeof text !== "string" || !text.startsWith("[") || text.startsWith("[[") || !text.endsWith("]")) return text;
  return evaluate(parseExpression(text.slice(1, -1)), scope);
}

// Evaluate every string in a JSON value.
export function evaluateValue(value, scope) {
  if (typeof value === "string") return evaluateString(value, scope);
  if (Array.isArray(value)) return value.map((item) => evaluateValue(item, scope));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, evaluateValue(item, scope)]));
  }
  return value;
}

// Back to template JSON: symbolic parts become expression strings.
export function toTemplateJson(value) {
  if (isSymbolic(value)) return `[${value.text}]`;
  if (Array.isArray(value)) return value.map(toTemplateJson);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, toTemplateJson(item)]));
  return value;
}
