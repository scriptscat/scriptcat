// 定义一个异步任务函数类型，返回 Promise
type TStackFn<T> = (...args: any[]) => Promise<T> | T;

// 链表节点类型，包含任务、Promise 的 resolve/reject、以及下一个节点
type TNode<T> = {
  task: TStackFn<T> | null;
  resolve: ((v: T | Promise<T>) => void) | null;
  reject: ((e?: any) => void) | null;
  next: TNode<T> | null;
};

// 队列（栈）结构，包含头部和尾部节点
type TStack<T> = {
  key: string;
  head: TNode<T> | null;
  tail: TNode<T> | null;
  retained: boolean; // 是否在 retainedStacks 中
};

// 全局存储不同 key 对应的任务队列
const stacks = {} as Record<string, TStack<any>>;

// 很多 key 每次请求都不同，全部留着会一直累积；用完即删则会使反复使用的 key 每次重建。
// 因此只留下固定数量，用环形缓冲记录：队列变空时放入，挤出最早的一个。每次只看一个，不需要扫描
const RETAINED_STACKS = 256;
const retainedStacks: (TStack<any> | undefined)[] = new Array(RETAINED_STACKS);
let retainedIndex = 0;

const retainStack = (stack: TStack<any>) => {
  const oldest = retainedStacks[retainedIndex];
  retainedStacks[retainedIndex] = stack;
  retainedIndex = (retainedIndex + 1) % RETAINED_STACKS;
  stack.retained = true;
  if (oldest) {
    oldest.retained = false;
    // 仍有任务的不能删除，否则同 key 的后续任务会与它并发；它变空时会再次放入
    if (!oldest.tail) delete stacks[oldest.key];
  }
};

/**
 * 异步执行任务队列中的任务
 * 会依次从 head 开始执行，直到队列为空
 */
const startAsync = async <T>(stack: TStack<T>) => {
  let node;
  while ((node = stack.head)) {
    const { task, resolve, reject } = node;

    // 目前节点的 task, resolve, reject 已被取出，清理回调引用
    node.task = node.resolve = node.reject = null;
    try {
      // 执行异步任务
      const ret = await task!();
      resolve!(ret);
    } catch (e: any) {
      reject!(e);
    }

    // 移动到下一个节点
    stack.head = node.next; // 更新head至下一个节点
    // 目前节点的 next 已被取出，清理引用
    node.next = null;
  }

  // 当队列为空时，重置 tail
  stack.tail = null;
  if (!stack.retained) retainStack(stack);
};

/**
 * 向指定 key 的队列中添加异步任务
 * 若该队列没有正在执行的任务（!stack.tail），则启动执行
 */
export const stackAsyncTask = <T>(key: string, task: TStackFn<T>): Promise<T> => {
  return new Promise((resolve, reject) => {
    // 获取或初始化对应 key 的队列
    const stack: TStack<T> = (stacks[key] ||= { key, head: null, tail: null, retained: false });
    const newNode: TNode<T> = { task, resolve, reject, next: null };

    // 入队逻辑
    if (!stack.tail) {
      // 队列为空时，设为首尾节点
      stack.head = newNode;
      stack.tail = newNode;

      // ⚠️ 注意：此时会启动任务执行
      // 请勿在外部代码中同时多次调用 startAsync
      // 当前逻辑依赖 “!stack.tail” 判断来避免并发执行
      startAsync<T>(stack);
    } else {
      // 队列不为空时，追加到尾部
      stack.tail.next = newNode;
      stack.tail = newNode;
    }
  });
};
