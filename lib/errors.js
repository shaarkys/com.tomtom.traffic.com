'use strict';

class TrafficError extends Error {
  constructor(code, status = 0, retryAt = 0) {
    super(code);
    this.name = 'TrafficError';
    this.code = code;
    this.status = status;
    this.retryAt = retryAt;
  }
}

module.exports = TrafficError;
