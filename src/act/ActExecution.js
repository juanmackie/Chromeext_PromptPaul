/**
 * @fileoverview Coordinator composing run-scoped Act execution and policy methods.
 * @module actExecution
 */
import { ActCheckpointMethods } from './ActCheckpoint.js';
import { ActPageContextMethods } from './ActPageContext.js';
import { ActPolicyGateMethods } from './ActPolicyGate.js';
import { ActWebMcpMethods } from './ActWebMcpExecution.js';
import { ActPageExecutionMethods } from './ActPageExecution.js';
import { ActTabExecutionMethods } from './ActTabExecution.js';
import { ActPromptMethods } from './ActPromptExecution.js';
const EXECUTION_METHOD_MODULES = [
  ActCheckpointMethods,
  ActPageContextMethods,
  ActPolicyGateMethods,
  ActWebMcpMethods,
  ActPageExecutionMethods,
  ActTabExecutionMethods,
  ActPromptMethods,
];
const copyMethods = (target, source) => {
  const descriptors = Object.getOwnPropertyDescriptors(source.prototype);
  delete descriptors.constructor;
  Object.defineProperties(target.prototype, descriptors);
};
export class ActExecutionMethods {}
for (const Methods of EXECUTION_METHOD_MODULES) copyMethods(ActExecutionMethods, Methods);
export const installActExecutionMethods = (target) => copyMethods(target, ActExecutionMethods);
