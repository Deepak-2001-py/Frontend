// Background jobs queue (JOBS_DRIVER=sqs). Messages are consumed by worker.js
// deployed as a regular Lambda function with this queue as its event source.
import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs'
import config from '../config/index.js'

let sqs

export async function sendJobMessage(job) {
  sqs ??= new SQSClient({ region: config.aws.region })
  await sqs.send(new SendMessageCommand({ QueueUrl: config.jobs.queueUrl, MessageBody: JSON.stringify(job) }))
}

// Re-read jobs for the jsonifier (QP_PARSE_DRIVER=sqs): {"type": "parse_qp" | "parse_solution",
// assignment_id, qp_id} to its queue (python-backend functions/jsonifier.py run_qp_job /
// run_solution_job). log: only recorded/logged. Both share QP_PARSE_DRIVER / QP_PARSE_QUEUE_URL.
export const qpParseRequests = [] // development/test inspection only (every job type)
let qpSendOverride

export async function sendPipelineJob(type, assignmentId, qpId) {
  const payload = { type, assignment_id: assignmentId, qp_id: qpId }
  if (config.drivers.qpParse !== 'sqs') {
    qpParseRequests.push(payload)
    console.log(JSON.stringify({ level: 'info', msg: 'jsonifier job (not sent: QP_PARSE_DRIVER=log)', ...payload }))
    return false
  }
  const message = { QueueUrl: config.qpParse.queueUrl, MessageBody: JSON.stringify(payload) }
  if (qpSendOverride) await qpSendOverride(message)
  else {
    sqs ??= new SQSClient({ region: config.aws.region })
    await sqs.send(new SendMessageCommand(message))
  }
  return true
}

export const sendQpParse = (assignmentId, qpId) => sendPipelineJob('parse_qp', assignmentId, qpId)
export const sendSolutionParse = (assignmentId, qpId) => sendPipelineJob('parse_solution', assignmentId, qpId)

/** Tests: capture re-parse sends ({ QueueUrl, MessageBody }); undefined restores the real client. */
export function setQpParseSender(fn) {
  qpSendOverride = fn
}
