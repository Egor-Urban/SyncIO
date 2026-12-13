# ./server/core/database.py



class ResultRows:
    def __init__(self, cursor):
        self.cursor = cursor


    @property
    def rowcount(self):
        return self.cursor.rowcount


    def fetchone(self):
        row = self.cursor.fetchone()
        if row is None:
            return None

        return Record(row)


    def fetchall(self):
        return [Record(row) for row in self.cursor.fetchall()]


class Record(dict):
    def __getitem__(self, key):
        if isinstance(key, int):
            return list(self.values())[key]

        return super().__getitem__(key)


class PostgresConnection:
    def __init__(self, url):
        import psycopg
        from psycopg.rows import dict_row

        options = "-c statement_timeout=30000 -c lock_timeout=10000 -c idle_in_transaction_session_timeout=60000"
        self.connection = psycopg.connect(url, autocommit=True, row_factory=dict_row, connect_timeout=5, options=options)
        self.transaction = None


    def execute(self, sql, parameters=()):
        if sql == "BEGIN IMMEDIATE":
            sql = "SELECT 1"

        sql = sql.replace("INTEGER PRIMARY KEY AUTOINCREMENT", "BIGSERIAL PRIMARY KEY")
        sql = sql.replace("ORDER BY rowid", "ORDER BY secret_hash")
        sql = sql.replace("?", "%s")
        cursor = self.connection.execute(sql, parameters)

        return ResultRows(cursor)


    def commit(self):
        self.connection.commit()


    def lock_slot(self, slot):
        self.execute("SELECT pg_advisory_xact_lock(hashtext(?))", (slot,))


    def notify_slot(self, slot):
        self.execute("SELECT pg_notify('syncio_changes', ?)", (slot,))


    def __enter__(self):
        self.transaction = self.connection.transaction()
        self.transaction.__enter__()

        return self


    def __exit__(self, *args):
        try:
            return self.transaction.__exit__(*args)
        finally:
            self.connection.close()
