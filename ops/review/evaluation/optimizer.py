"""One isolated GEPA proposal. Only the parent can perform metered inference."""
from contextlib import redirect_stderr, redirect_stdout
from io import StringIO
import logging

import dspy
from gepa.utils.stop_condition import MaxCandidateProposalsStopper


# DSPy 3.5.1 normally applies inspect.cleandoc to signature instructions. Keep
# exact text both in the seed and when GEPA reconstructs a candidate program.
class _Exact(type(dspy.Signature)):
    @property
    def instructions(cls):
        return cls.__doc__


class _Score(dspy.Signature, metaclass=_Exact):
    index: int = dspy.InputField()
    score: float = dspy.OutputField()

    @classmethod
    def with_instructions(cls, instructions):
        class Wording(_Score):
            __doc__ = instructions
        return Wording


def optimize(plan, generate, reflect) -> str | None:
    """Compile one wording component; return only a validation-selected change."""
    edit = plan['edit']
    proposal, selection = plan['proposal'], plan['selection']
    limit = plan['metric_calls']
    # GEPA checks the metric budget between iterations, not inside a batch.
    # Budget both parent and child on the proposal batch and full selection.
    if not proposal or not selection or limit < 2 * (len(proposal) + len(selection)):
        raise ValueError('Insufficient search budget')
    cases = proposal + selection
    examples = [dspy.Example(index=i).with_inputs('index') for i in range(len(cases))]
    failure = None
    reflected = False
    calls = 0

    # DSPy may turn errors into low scores and GEPA can retry failed proposers.
    # Latch the first exception before returning control to either SDK.
    class Controlled(dspy.Predict):
        def forward(self, index):
            nonlocal calls, failure
            score = 0.0
            if failure is None:
                try:
                    if calls >= limit:
                        raise ValueError('Search limit reached')
                    calls += 1
                    score = generate(self.signature.instructions, cases[index])
                    if type(score) not in (int, float) or not 0 <= score <= 1:
                        raise ValueError('Invalid score')
                except Exception as error:
                    failure = error
                    score = 0.0
            # Use DSPy's normal trace bookkeeping, never its LM dispatch.
            return self._forward_postprocess([{'score': score}], self.signature, {'index': index})

    class Student(dspy.Module):
        def __init__(self):
            self.wording = Controlled(_Score.with_instructions(edit))

        def forward(self, index):
            return self.wording(index=index)

    def metric(gold, pred, trace=None, pred_name=None, pred_trace=None):
        if pred_name is None:
            return pred.score
        return dspy.Prediction(score=pred.score, feedback='pass' if pred.score == 1 else 'miss')

    def propose(candidate, reflective_dataset, components_to_update):
        nonlocal reflected, failure
        if failure is not None:
            return {}
        try:
            if reflected or candidate != {'wording': edit} or components_to_update != ['wording']:
                raise ValueError('Unexpected reflection scope')
            reflected = True
            feedback = [row['Feedback'] for row in reflective_dataset['wording']]
            if not feedback or not set(feedback) <= {'pass', 'miss'}:
                raise ValueError('Invalid feedback')
            wording = reflect(feedback)
            if type(wording) is not str or not wording:
                raise ValueError('Invalid proposal')
            return {} if wording == edit else {'wording': wording}
        except Exception as error:
            failure = error
            return {}

    search = dspy.GEPA(metric, max_metric_calls=limit, reflection_minibatch_size=len(proposal),
                       instruction_proposer=propose, num_threads=1, seed=plan['seed'],
                       skip_perfect_score=False, use_merge=False,
                       gepa_kwargs={'stop_callbacks': MaxCandidateProposalsStopper(1)})
    # The pinned SDK logs candidate text and unconditionally enables tqdm.
    logger = logging.getLogger(dspy.GEPA.__module__)
    disabled = logger.disabled
    try:
        logger.disabled = True
        with redirect_stderr(StringIO()), redirect_stdout(StringIO()):
            result = search.compile(Student(), trainset=examples[:len(proposal)],
                                    valset=examples[len(proposal):])
    finally:
        logger.disabled = disabled
        if failure is not None:
            raise failure
    if not reflected:
        raise ValueError('No reflection completed')
    winner = result.wording.signature.instructions
    return winner if winner != edit else None
