/**
 * 使对象不会被当作 thenable：Promise 以对象兑现时会读取它的 then，读取落到 Object.prototype 上时，
 * 页面设的访问器能取得该对象。以带有能力的对象兑现 Promise 之前须先经此处理
 */
export const notThenable = <T extends object>(object: T): T => {
  const descriptor = Object.create(null);
  descriptor.value = undefined;
  return Object.defineProperty(object, "then", descriptor);
};
