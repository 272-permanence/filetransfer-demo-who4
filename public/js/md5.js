// md5.js —— 前端 MD5 计算（不依赖任何第三方库）。
// 作用：给每个分片算 chunkMd5，也给整个大文件算总 hash；浏览器里用 FileReader/Blob.arrayBuffer 读数据后喂给它。
// 关键函数：Md5.append(bytes) 增量追加、Md5.hex() 输出 32 位小写十六进制、Md5.hashHex(bytes) 一次性计算。
// 失败路径：文件被修改或读取失败会抛异常，上层捕获后提示“计算指纹失败，请重新选择文件”。
(function (global) {
  'use strict';

  var S = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
  ];

  var K = new Int32Array(64);
  for (var ki = 0; ki < 64; ki += 1) {
    K[ki] = Math.floor(Math.abs(Math.sin(ki + 1)) * 0x100000000) | 0;
  }

  function rotl(x, c) {
    return (x << c) | (x >>> (32 - c));
  }

  function Md5() {
    this.state = new Int32Array([0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476]);
    this.buffer = new Uint8Array(64);
    this.bufferLen = 0;
    this.totalLen = 0;
    this.finished = false;
  }

  Md5.prototype._compress = function (block) {
    var M = new Int32Array(16);
    for (var j = 0; j < 16; j += 1) {
      var o = j * 4;
      M[j] = block[o] | (block[o + 1] << 8) | (block[o + 2] << 16) | (block[o + 3] << 24);
    }

    var A = this.state[0];
    var B = this.state[1];
    var C = this.state[2];
    var D = this.state[3];

    for (var i = 0; i < 64; i += 1) {
      var F;
      var g;
      if (i < 16) {
        F = (B & C) | (~B & D);
        g = i;
      } else if (i < 32) {
        F = (D & B) | (~D & C);
        g = (5 * i + 1) & 15;
      } else if (i < 48) {
        F = B ^ C ^ D;
        g = (3 * i + 5) & 15;
      } else {
        F = C ^ (B | ~D);
        g = (7 * i) & 15;
      }
      var tmp = D;
      D = C;
      C = B;
      var sum = (A + F + K[i] + M[g]) | 0;
      B = (B + rotl(sum, S[i])) | 0;
      A = tmp;
    }

    this.state[0] = (this.state[0] + A) | 0;
    this.state[1] = (this.state[1] + B) | 0;
    this.state[2] = (this.state[2] + C) | 0;
    this.state[3] = (this.state[3] + D) | 0;
  };

  // 只吃数据、不更新 totalLen；供 append 和最后的 padding 复用
  Md5.prototype._appendRaw = function (data) {
    var offset = 0;
    if (this.bufferLen > 0) {
      var need = 64 - this.bufferLen;
      var take = Math.min(need, data.length);
      this.buffer.set(data.subarray(0, take), this.bufferLen);
      this.bufferLen += take;
      offset += take;
      if (this.bufferLen === 64) {
        this._compress(this.buffer);
        this.bufferLen = 0;
      }
    }
    while (offset + 64 <= data.length) {
      this._compress(data.subarray(offset, offset + 64));
      offset += 64;
    }
    if (offset < data.length) {
      this.buffer.set(data.subarray(offset), 0);
      this.bufferLen = data.length - offset;
    }
  };

  Md5.prototype.append = function (data) {
    if (this.finished) throw new Error('MD5 已经结束，不能继续追加');
    var bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    this.totalLen += bytes.length;
    this._appendRaw(bytes);
    return this;
  };

  function hexByte(n) {
    return (n < 16 ? '0' : '') + n.toString(16);
  }

  Md5.prototype.hex = function () {
    if (this.finished) throw new Error('MD5 已经结束');
    this.finished = true;

    var rem = this.totalLen % 64;
    var padLen = rem < 56 ? 56 - rem : 120 - rem;
    var pad = new Uint8Array(padLen + 8);
    pad[0] = 0x80;

    var bits = this.totalLen * 8;
    var lo = bits % 0x100000000;
    var hi = Math.floor(bits / 0x100000000);
    var p = padLen;
    pad[p] = lo & 0xff;
    pad[p + 1] = (lo >>> 8) & 0xff;
    pad[p + 2] = (lo >>> 16) & 0xff;
    pad[p + 3] = (lo >>> 24) & 0xff;
    pad[p + 4] = hi & 0xff;
    pad[p + 5] = (hi >>> 8) & 0xff;
    pad[p + 6] = (hi >>> 16) & 0xff;
    pad[p + 7] = (hi >>> 24) & 0xff;

    this._appendRaw(pad);

    var out = '';
    for (var i = 0; i < 4; i += 1) {
      var w = this.state[i];
      out += hexByte(w & 0xff);
      out += hexByte((w >>> 8) & 0xff);
      out += hexByte((w >>> 16) & 0xff);
      out += hexByte((w >>> 24) & 0xff);
    }
    return out;
  };

  Md5.hashHex = function (data) {
    var m = new Md5();
    m.append(data);
    return m.hex();
  };

  global.Md5 = Md5;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { Md5: Md5 };
  }
})(typeof window !== 'undefined' ? window : globalThis);
