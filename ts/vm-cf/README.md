# cloudflare implementation of voidmerge

## fn_mib_milli pricing

cf dynamic workers are allocated 128 MiB of memory. The default heap max (32) is not honored, but also concurrent calls go into the same dynamic worker. For reasonable load this evens out, but on the edges makes extra memory available for infrequent requests, and possibility of OOM on many concurrent requests. This may need to be addressed depending on usage.
