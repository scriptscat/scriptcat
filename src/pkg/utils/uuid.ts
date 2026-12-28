import { v4 } from "uuid";

export const uuidv4: () => string = typeof crypto.randomUUID === "function" ? crypto.randomUUID.bind(crypto) : v4;
