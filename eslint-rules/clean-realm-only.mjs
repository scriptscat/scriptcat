import ts from "typescript";

/**
 * inject.js 与网页同环境，网页能改写任何原型上的方法。凭类型信息找出对浏览器与 JavaScript 自带成员的使用，
 * 只放行下面列出的，其余一律报错：新的方法、下标写法、解构都不会遗漏。
 *
 * 类型为 any 时无从判断，因此也不允许调用其方法
 */

/** 干净环境的静态成员。不含内部使用迭代器的（如 Object.fromEntries），也不含结果会带出干净环境对象的 JSON.parse */
const staticMembers = {
  Object: [
    ...["assign", "create", "defineProperty", "getOwnPropertyDescriptor", "getOwnPropertyDescriptors"],
    ...["getOwnPropertyNames", "getPrototypeOf", "hasOwn", "is", "isExtensible", "keys", "setPrototypeOf"],
    "propertyIsEnumerable",
  ],
  Reflect: ["apply", "construct", "deleteProperty", "get", "ownKeys"],
  JSON: ["stringify"],
  Array: ["isArray"],
  ArrayBuffer: ["isView"],
  Symbol: ["asyncIterator", "hasInstance", "toStringTag"],
};

/** 实例成员，键为声明它的类型 */
const instanceMembers = {
  // 实例由冻结的副本创建，见 createRealm
  Map: ["delete", "forEach", "get", "has", "set", "size"],
  Set: ["add", "clear", "delete", "forEach", "has", "size"],
  WeakMap: ["delete", "get", "has", "set"],
  // 自有属性，不经过原型
  Array: ["length"],
  ReadonlyArray: ["length"],
  ArrayLike: ["length"],
  String: ["length"],
  // 只用来转述脚本自己的错误，网页改写原型最多影响错误的文字
  Error: ["message", "name", "stack"],
};

/** 只有数据字段的选项对象，本就由 inject.js 自己以没有原型的对象填写 */
const optionTypes = ["PropertyDescriptor", "TypedPropertyDescriptor", "ProxyHandler", "UnderlyingDefaultSource"];

/** 可以用 new 创建的内置类型；会到脚本或网页手里的，须用 pageRealm */
const constructible = ["FinalizationRegistry", "Map", "Proxy", "Set", "WeakMap"];

export default {
  meta: {
    type: "problem",
    schema: [{ type: "object", properties: { globals: { type: "array", items: { type: "string" } } } }],
    messages: {
      member:
        "{{owner}}.{{name}} 不在白名单里，网页可能已改写它。请用 native_methods.ts 等处启动时保存的原生实现；确实安全的，加入 eslint-rules/clean-realm-only.mjs。",
      unknown: "类型为 any，无法确认 .{{name}}() 不是网页可改写的内置方法。请写明类型。",
      construct: "new {{name}} 不在白名单里。会到脚本或网页手里的对象请用 pageRealm 创建。",
      iterable: "以可迭代对象创建 {{name}} 会使用网页可改写的迭代器，请逐项加入。",
      coerce: "把对象转成字符串会调用网页可改写的 toString，请只拼接字符串与数字。",
    },
  },
  create(context) {
    const services = context.sourceCode.parserServices;
    const checker = services.program.getTypeChecker();
    const typeOf = (node) => checker.getTypeAtLocation(services.esTreeNodeToTSNodeMap.get(node));
    const cleanGlobals = new Set(context.options[0]?.globals);

    const isBuiltIn = (declaration) => {
      const file = declaration.getSourceFile();
      return services.program.isSourceFileDefaultLibrary(file) || file.fileName.includes("/node_modules/");
    };

    const isGlobal = (node) => {
      if (node.type !== "Identifier") return false;
      let scope = context.sourceCode.getScope(node);
      while (scope) {
        const variable = scope.set.get(node.name);
        if (variable) return variable.defs.length === 0;
        scope = scope.upper;
      }
      return true;
    };
    const isCleanGlobal = (node) => isGlobal(node) && cleanGlobals.has(node.name);
    const unwrap = (node) => {
      while (/^(TS(As|NonNull|Satisfies)Expression|ChainExpression)$/.test(node.type)) node = node.expression;
      // 只在单元测试里走的分支不进入产物
      const isTestOnly =
        node.type === "ConditionalExpression" && /VI_TESTING/.test(context.sourceCode.getText(node.test));
      return isTestOnly ? unwrap(node.alternate) : node;
    };
    const memberName = (node) => {
      if (!node.computed) return node.property.name;
      return node.property.type === "Literal" && typeof node.property.value === "string"
        ? node.property.value
        : undefined;
    };
    /** 形如 String.prototype，其上的方法在启动时读取，取自干净环境 */
    const isCleanPrototype = (node) =>
      node.type === "MemberExpression" && memberName(node) === "prototype" && isCleanGlobal(unwrap(node.object));
    const isPageRealm = (node) => {
      while (node.type === "MemberExpression") node = unwrap(node.object);
      return node.type === "Identifier" && node.name === "pageRealm";
    };

    /** @param isCall 是否当作方法调用 */
    const check = (node, source, name, isCall) => {
      source = unwrap(source);
      if (isPageRealm(source) || isCleanPrototype(source)) return;
      if (isCleanGlobal(source)) {
        if (name === "prototype" || staticMembers[source.name]?.includes(name)) return;
        context.report({ node, messageId: "member", data: { owner: source.name, name } });
        return;
      }
      const type = checker.getNonNullableType(typeOf(source));
      if (type.flags & ts.TypeFlags.Any) {
        if (isCall) context.report({ node, messageId: "unknown", data: { name } });
        return;
      }
      const property = checker.getPropertyOfType(checker.getApparentType(type), name);
      for (const declaration of property?.declarations ?? []) {
        if (!isBuiltIn(declaration)) continue;
        const owner = declaration.parent.name?.text ?? "";
        if (instanceMembers[owner]?.includes(name) || optionTypes.includes(owner)) continue;
        context.report({ node, messageId: "member", data: { owner: owner || "内置类型", name } });
        return;
      }
    };

    const isPrimitive = (type) =>
      type.isUnion()
        ? type.types.every(isPrimitive)
        : (type.flags & (ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BooleanLike)) !== 0;
    const checkCoercion = (node) => {
      if (!isPrimitive(typeOf(node))) context.report({ node, messageId: "coerce" });
    };

    return {
      MemberExpression(node) {
        const name = memberName(node);
        if (name === undefined) return;
        const { parent } = node;
        // delete 只作用于自有属性；process.env 在编译时已替换
        if (parent.type === "UnaryExpression" && parent.operator === "delete") return;
        if (node.object.type === "Identifier" && node.object.name === "process") return;
        check(node, node.object, name, parent.type === "CallExpression" && parent.callee === node);
      },
      ObjectPattern(node) {
        const { parent } = node;
        const source = parent.type === "VariableDeclarator" ? parent.init : undefined;
        for (const property of node.properties) {
          if (property.type !== "Property" || property.computed) continue;
          const name = property.key.name ?? String(property.key.value);
          if (source) check(property, source, name, false);
          else check(property, node, name, false);
        }
      },
      NewExpression(node) {
        if (!isGlobal(node.callee)) return;
        const { name } = node.callee;
        if (!constructible.includes(name)) context.report({ node, messageId: "construct", data: { name } });
        else if (/^(Map|Set|WeakMap)$/.test(name) && node.arguments.length)
          context.report({ node, messageId: "iterable", data: { name } });
      },
      TemplateLiteral(node) {
        node.expressions.forEach(checkCoercion);
      },
      "BinaryExpression[operator='+']"(node) {
        checkCoercion(node.left);
        checkCoercion(node.right);
      },
    };
  },
};
