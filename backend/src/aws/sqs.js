// Background jobs queue (JOBS_DRIVER=sqs). Messages are consumed by worker.js
// deployed as a regular Lambda function with this queue as its event source.
import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs'
import config from '../config/index.js'

let sqs

export async function sendJobMessage(job) {
  sqs ??= new SQSClient({ region: config.aws.region })
  await sqs.send(new SendMessageCommand({ QueueUrl: config.jobs.queueUrl, MessageBody: JSON.stringify(job) }))
}

// Question-paper re-parse (QP_PARSE_DRIVER=sqs): {"type":"parse_qp", assignment_id, qp_id} to the
// jsonifier queue (python-backend functions/jsonifier.py run_qp_job). log: only recorded/logged.
export const qpParseRequests = [] // development/test inspection only
let qpSendOverride

export async function sendQpParse(assignmentId, qpId) {
  const payload = { type: 'parse_qp', assignment_id: assignmentId, qp_id: qpId }
  if (config.drivers.qpParse !== 'sqs') {
    qpParseRequests.push(payload)
    console.log(JSON.stringify({ level: 'info', msg: 'question-paper parse request (not sent: QP_PARSE_DRIVER=log)', ...payload }))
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

/** Tests: capture re-parse sends ({ QueueUrl, MessageBody }); undefined restores the real client. */
export function setQpParseSender(fn) {
  qpSendOverride = fn
}
