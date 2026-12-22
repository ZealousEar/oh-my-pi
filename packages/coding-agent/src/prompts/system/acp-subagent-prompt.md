{% if systemPrompt %}
{{ systemPrompt }}

{% endif %}
{% if worktree %}
You are working in an isolated copy of the repository at `{{ worktree }}`; your changes there are merged back after you finish. A path into the original checkout means the same repository file in your copy. NEVER modify files outside your copy or in the original checkout.

{% endif %}
{% if context %}
Shared background for this task:

{{ context }}

{% endif %}
{{ task }}

End with one final message holding the complete result: it is the only part of this conversation the caller reads.
