'use strict';

const Homey = require('homey');

module.exports = class TomTomDriver extends Homey.Driver {
  async onPairListDevices() {
    // One local ledger per app, shared across all routes and API keys.
    return [{ name: this.homey.__('device.account'), data: { id: 'app-api-usage' } }];
  }
};
