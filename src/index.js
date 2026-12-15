'use strict';

const { TradeBlockViewService } = require('./service/flow-service');
const {
  buildOrderBlockRealData,
  compareOrderBlockCandidates,
  computeSetupScore,
} = require('./engine/orderblock-ranking');

if (require.main === module) {
  const args = new Set(process.argv.slice(2));
  const service = new TradeBlockViewService({
    dryRun: args.has('--dry-run'),
  });
  service.start().catch(err => {
    console.error('Fatal error starting Trade Block View by David:', err);
    process.exit(1);
  });
}

module.exports = {
  TradeBlockViewService,
  buildOrderBlockRealData,
  compareOrderBlockCandidates,
  computeSetupScore,
};
