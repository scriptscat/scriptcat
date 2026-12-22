// 按模块引入：crypto-js 的入口会带上全部加密算法
import WordArray from "crypto-js/lib-typedarrays";
import Base64 from "crypto-js/enc-base64";
import MD5 from "crypto-js/md5";
import SHA1 from "crypto-js/sha1";
import SHA256 from "crypto-js/sha256";
import SHA384 from "crypto-js/sha384";
import SHA512 from "crypto-js/sha512";

export function calculateMd5(blob: Blob) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.readAsArrayBuffer(blob);
    reader.onloadend = function () {
      if (!reader.result) {
        reject(new Error("result is null"));
      } else {
        const result = calculateMD5FromArrayBuffer(<ArrayBuffer>reader.result);
        resolve(result);
      }
    };
  });
}

export function md5OfText(text: string) {
  return MD5(text).toString();
}

export function sha256OfText(text: string) {
  return SHA256(text).toString();
}

function calculateMD5FromArrayBuffer(a: ArrayBuffer) {
  const wordArray = WordArray.create(a);
  return MD5(wordArray).toString();
}

export function calculateHashFromArrayBuffer(a: ArrayBuffer) {
  const wordArray = WordArray.create(<ArrayBuffer>a);
  // 计算各种哈希值
  const ret = {
    md5: MD5(wordArray),
    sha1: SHA1(wordArray),
    sha256: SHA256(wordArray),
    sha384: SHA384(wordArray),
    sha512: SHA512(wordArray),
  };
  return {
    md5: ret.md5.toString(),
    sha1: ret.sha1.toString(),
    sha256: ret.sha256.toString(),
    sha384: ret.sha384.toString(),
    sha512: ret.sha512.toString(),
    integrity: {
      md5: ret.md5.toString(Base64),
      sha1: ret.sha1.toString(Base64),
      sha256: ret.sha256.toString(Base64),
      sha384: ret.sha384.toString(Base64),
      sha512: ret.sha512.toString(Base64),
    },
  };
}
