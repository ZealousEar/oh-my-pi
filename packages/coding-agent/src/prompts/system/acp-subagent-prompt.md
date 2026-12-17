{% if systemPrompt %}
{{ systemPrompt }}

{% endif %}
{% if context %}
Shared background for this task:

{{ context }}

{% endif %}
{{ task }}

End with one final message holding the complete result: it is the only part of this conversation the caller reads.
