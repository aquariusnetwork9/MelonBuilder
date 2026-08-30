/**
 * Offline proof that the bots accept teleports from the operator and NOBODY else.
 *
 * `/tpy` hands over the location of the stash. On 6b6t a player's chat reaches the client as a
 * system message, so "the server said it" is not a thing the delivery path can tell you — it has to
 * be decided from the text. Every hostile line below is one a real player could type in public chat.
 */
import { isOperatorRequest, teleportRequestFrom } from './dist/operatortp.js';

let passed = 0;
let failed = 0;
const ok = (label, condition) => {
  if (condition) { passed += 1; console.log(`  ok   ${label}`); }
  else { failed += 1; console.log(`  FAIL ${label}`); }
};

const OP = 'operator_1';

console.log('\n[1. the real request is accepted]');
{
  ok('the server sentence, verbatim', isOperatorRequest('operator_1 wants to teleport to you.', OP));
  ok('without the full stop', isOperatorRequest('operator_1 wants to teleport to you', OP));
  ok('names are case-insensitive', isOperatorRequest('Operator_1 wants to teleport to you.', OP));
  ok('so is the configured name', isOperatorRequest('operator_1 wants to teleport to you.', 'OPERATOR_1'));
  ok('surrounding whitespace is ignored', isOperatorRequest('  operator_1 wants to teleport to you.  ', OP));
  ok('the requester is reported', teleportRequestFrom('operator_1 wants to teleport to you.') === 'operator_1');
}

console.log('\n[2. a request from anyone else is refused]');
{
  ok('a stranger', !isOperatorRequest('RandomGuy99 wants to teleport to you.', OP));
  ok('a lookalike name', !isOperatorRequest('operator_1e wants to teleport to you.', OP));
  ok('a prefixed lookalike', !isOperatorRequest('xoperator_1 wants to teleport to you.', OP));
  ok('an underscored lookalike', !isOperatorRequest('operat_or1 wants to teleport to you.', OP));
}

console.log('\n[3. PLAYER CHAT CANNOT TRIGGER IT]');
{
  /**
   * The attack: say the magic sentence in public chat. It arrives as a system message with a null
   * sender, exactly like a real notice, so only the shape of the line separates them.
   */
  ok('plain player chat', !isOperatorRequest('Griefer1 » operator_1 wants to teleport to you.', OP));
  ok('ranked player chat', !isOperatorRequest('[Elite] Griefer1 » operator_1 wants to teleport to you.', OP));
  ok('angle-bracket chat', !isOperatorRequest('<Griefer1> operator_1 wants to teleport to you.', OP));
  ok('the operator quoted by someone else', !isOperatorRequest('[Prime] Someone » operator_1 wants to teleport to you', OP));
}

console.log('\n[4. the name must START the line]');
{
  // Anchoring is the second gate: even if a line slipped past the chat check, it cannot match with
  // anything in front of the name.
  ok('a trailing clause', !isOperatorRequest('note: operator_1 wants to teleport to you.', OP));
  ok('a leading word', !isOperatorRequest('Player operator_1 wants to teleport to you.', OP));
  ok('embedded mid-sentence', !isOperatorRequest('I heard operator_1 wants to teleport to you', OP));
}

console.log('\n[5. ordinary server chatter is not a request]');
{
  ok('a join notice', !isOperatorRequest('the operator joined the game', OP));
  ok('a death notice', !isOperatorRequest('the operator was slain by a zombie', OP));
  ok('the bare name', !isOperatorRequest('operator_1', OP));
  ok('the accept hint the server sends next', !isOperatorRequest('Type /tpy the operator to accept or /tpn the operator to deny.', OP));
  ok('an unrelated line', !isOperatorRequest('Teleporting in 15 seconds... [Cancel]', OP));
  ok('an empty line', !isOperatorRequest('', OP));
  ok('a different request wording', !isOperatorRequest('the operator wants you to teleport to them.', OP));
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
