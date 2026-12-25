/** 以副本遮蔽的全局变量，次序与 cleanIntrinsics 求值所得的数组一致 */
export const copiedIntrinsicNames = ["Object", "Map", "Set", "WeakMap", "Reflect", "JSON"] as const;

/**
 * 以原生构造器自身遮蔽的全局变量：避免页面替换同名全局后，经构造参数取得连接等对象。
 * 与页面共用同一对象，instanceof 的结果不变，但其静态方法与原型仍可被页面改写
 */
export const capturedConstructorNames = [
  "Promise",
  "Proxy",
  "Error",
  "ArrayBuffer",
  "Uint8Array",
  "Blob",
  "TextDecoder",
  "DOMParser",
  "ReadableStream",
  "Response",
] as const;

/** inject.js 里被遮蔽的全部全局变量，次序与 cleanIntrinsics 求值所得的数组一致 */
export const cleanIntrinsicNames = [...copiedIntrinsicNames, ...capturedConstructorNames] as const;

/**
 * 页面环境原本没有、打包的代码却会在存在时采用的全局变量，在 inject.js 里一律遮蔽为 undefined。
 * 否则同源窗口抢先定义后，桥消息等会交给它的函数
 */
export const absentGlobalNames = ["cloneInto", "browser", "wrappedJSObject", "Buffer"] as const;

/**
 * 求值得到 cleanIntrinsicNames 各全局变量的值。写进注册代码，在 document_start 先于页面脚本执行，供 inject.js 遮蔽同名全局
 *
 * inject.js 与页面同环境，页面随后改写原生的静态方法或 Map.prototype 等时，副本仍使用原生实现。
 * 副本均已冻结：脚本可能拿到其实例，页面不能借实例的原型反过来改写副本。
 * 迭代器仍是页面能改写的，遍历副本的实例要用 forEach；以数组构造也会用到迭代器，要逐个加入。
 * 以源码文本维护：写成函数再转成源码，会被压缩器改写或引用打包产物里的辅助函数
 */
export const cleanIntrinsics = `(() => {
  "use strict";
  const NativeObject = Object;
  const { defineProperties, getOwnPropertyDescriptors, freeze, create } = NativeObject;
  const CleanObject = function (value) { return NativeObject(value); };
  defineProperties(CleanObject, getOwnPropertyDescriptors(NativeObject));
  const cloneClass = (Native) => {
    const Clean = class extends Native {};
    const { prototype, ...statics } = getOwnPropertyDescriptors(Native);
    const { constructor, ...methods } = getOwnPropertyDescriptors(Native.prototype);
    defineProperties(Clean, statics);
    defineProperties(Clean.prototype, methods);
    freeze(Clean.prototype);
    return freeze(Clean);
  };
  const cloneNamespace = (Native) => freeze(create(null, getOwnPropertyDescriptors(Native)));
  return [
    freeze(CleanObject), cloneClass(Map), cloneClass(Set), cloneClass(WeakMap),
    cloneNamespace(Reflect), cloneNamespace(JSON),
    ${capturedConstructorNames.join(", ")},
  ];
})()`;
