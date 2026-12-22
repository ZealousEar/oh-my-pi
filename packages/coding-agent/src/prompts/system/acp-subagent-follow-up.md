{% for message in messages %}
Message from `{{ message.from }}`:

{{ message.body }}

{% endfor %}
End with one final message holding the complete answer: it is the only part of this turn the sender reads.
